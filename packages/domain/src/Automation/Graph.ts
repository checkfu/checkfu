import {
	ArtifactContentType,
	ArtifactPath,
	AutomationGraph,
	AutomationResourceNode,
	AutomationRunStep,
	ContentSha256,
	DEFAULT_AUTOMATION_GRAPH,
	DEFAULT_AUTOMATION_SCRIPT_CALLS,
	FileName,
	MAX_AUTOMATION_CHOICES,
	MAX_AUTOMATION_CODE_TIMEOUT_SECONDS,
	MAX_AUTOMATION_DECISION_INPUT_BYTES,
	MAX_AUTOMATION_BATCH_ITEMS,
	MAX_AUTOMATION_EACH_ITEMS,
	MAX_AUTOMATION_EACH_OUTPUT_BYTES,
	MAX_AUTOMATION_EACH_SCRIPT_CALLS,
	MAX_AUTOMATION_INLINE_OUTPUT_BYTES,
	MAX_AUTOMATION_NODES,
	MAX_AUTOMATION_RESULT_LENGTH,
	MAX_AUTOMATION_RUN_STEPS,
	MAX_AUTOMATION_STORED_OUTPUT_BYTES,
	MAX_WORKFLOW_AGENT_OUTPUT_LENGTH,
	matchesAutomationArgumentTypes,
	MemoryPath,
} from "@checkfu/sdk/Schemas"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import type {
	AutomationChildBranch,
	AutomationComparison,
	AutomationCondition,
	AutomationGuard,
	AutomationHttpNode,
	AutomationHttpPreview,
	AutomationId,
	AutomationNode,
	AutomationQuestion,
	AutomationResourceAction,
	AutomationScriptCall,
	AutomationActionAttempt,
	AutomationToolPreview,
	SessionId,
} from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as SchemaIssue from "effect/SchemaIssue"
import type { AutomationStepStart, AutomationWaitResolution } from "./AutomationTypes.ts"
import type { WorkflowCodeOutput, WorkflowCodeRequest } from "./WorkflowCode.external.ts"
import type { WorkflowToolRequest } from "./WorkflowTool.external.ts"
import type { WorkflowModelRequest } from "./WorkflowModel.external.ts"
import { isWorkflowOutputSchema } from "./WorkflowModelSchema.ts"
import { branchExits, followRepeat, nodeVisitKey, repeatExits } from "./WorkflowLoop.ts"

export { AutomationGraph, AutomationRunStep }

const UNSURE_EXIT = "unsure"
const ERROR_EXIT = "error"
const ELSE_EXIT = "else"
export const DEFAULT_YES_NO_SURE_AT = 0.7
export const DEFAULT_CHOICE_SURE_AT = 0.67
const DEFAULT_SCORE_SURE_AT = 0.7
export const DEFAULT_DECIDE_MODEL = "jev-latest"
const MAX_AUTOMATION_GRAPH_TEXT_LENGTH = 100_000
export const MAX_AUTOMATION_DELIVERY_BODY_LENGTH = 65_536

export const DEFAULT_GRAPH = DEFAULT_AUTOMATION_GRAPH

export const DEFAULT_WORKFLOW_WAIT_SECONDS = 24 * 60 * 60

const AutomationGraphText = Schema.String.check(
	Schema.isMaxLength(MAX_AUTOMATION_GRAPH_TEXT_LENGTH),
)
const AutomationResultText = Schema.String.check(Schema.isMaxLength(MAX_AUTOMATION_RESULT_LENGTH))
const fitsResult = Schema.is(AutomationResultText)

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
const OPEN = "{{"
const CLOSE = "}}"
const TRIGGER_ROOT = "trigger"
const NODES_ROOT = "nodes"
const WORKFLOW_REFERENCE = /^\s*(?:trigger|nodes)\b/u
const POINTER_ROOT = /^(?:trigger|nodes)#\//u
const DOTTED_FIELD = /^[a-zA-Z0-9_-]+$/u
const RUN_FIELDS: ReadonlySet<string> = new Set(["answer", "probability"])

type Json = Schema.Json

export interface AutomationTriggerContext {
	readonly type: "schedule" | "manual" | "incoming" | "platform" | "poll"
	readonly scheduled_at: string | null
	readonly source: string | null
	readonly event: string | null
	readonly body: Json
	readonly item?: Json
	readonly index?: number
}

type TemplatePart =
	| { readonly kind: "text"; readonly text: string }
	| {
			readonly kind: "reference"
			readonly written: string
			readonly path: ReadonlyArray<string>
			readonly pointer: boolean
	  }

export function workflowFieldPath(
	root: typeof TRIGGER_ROOT | typeof NODES_ROOT,
	fields: ReadonlyArray<string>,
): string | undefined {
	if (fields.every((field) => DOTTED_FIELD.test(field))) {
		return [root, ...fields].join(".")
	}
	if (!fields.every((field) => field.isWellFormed())) {
		return undefined
	}
	const tokens = fields.map((field) =>
		encodeURIComponent(field.replaceAll("~", "~0").replaceAll("/", "~1")),
	)
	return `${root}#/${tokens.join("/")}`
}

function pointerPath(reference: string, prefix: string): ReadonlyArray<string> | null {
	try {
		const pointer = decodeURIComponent(reference.slice(prefix.length))
		if (/~(?:[^01]|$)/u.test(pointer) || /[{}]/u.test(reference)) {
			return null
		}
		return [
			prefix.slice(0, -2),
			...pointer.split("/").map((token) => token.replaceAll("~1", "/").replaceAll("~0", "~")),
		]
	} catch {
		return null
	}
}

const parseTemplate = (
	template: string,
	allowLiteral = false,
): ReadonlyArray<TemplatePart> | null => {
	const parts: Array<TemplatePart> = []
	let rest = template
	while (rest.length > 0) {
		const open = rest.indexOf(OPEN)
		if (open === -1) {
			parts.push({ kind: "text", text: rest })
			return parts
		}
		const before = rest.slice(0, open)
		if (before.length > 0) {
			parts.push({ kind: "text", text: before })
		}
		if (allowLiteral && !WORKFLOW_REFERENCE.test(rest.slice(open + OPEN.length))) {
			parts.push({ kind: "text", text: OPEN })
			rest = rest.slice(open + OPEN.length)
			continue
		}
		const close = rest.indexOf(CLOSE, open + OPEN.length)
		if (close === -1) {
			return null
		}
		const reference = rest.slice(open + OPEN.length, close).trim()
		const prefix = POINTER_ROOT.exec(reference)?.[0]
		const path = prefix === undefined ? reference.split(".") : pointerPath(reference, prefix)
		if (
			path === null ||
			(prefix === undefined && path.some((part) => part === "" || /[{}]/u.test(part))) ||
			!(
				path[0] === TRIGGER_ROOT ||
				(path[0] === NODES_ROOT &&
					((path.length === 3 && RUN_FIELDS.has(path[2] ?? "")) || path[2] === "output"))
			)
		) {
			return null
		}
		parts.push({ kind: "reference", written: reference, path, pointer: prefix !== undefined })
		rest = rest.slice(close + CLOSE.length)
	}
	return parts
}

const isList = (value: Json): value is ReadonlyArray<Json> => Array.isArray(value)

const isRecord = (value: Json): value is { readonly [key: string]: Json } =>
	typeof value === "object" && value !== null && !isList(value)

/** The value a reference names, null included, or undefined when there is no such field. */
const find = (
	context: AutomationTriggerContext,
	steps: ReadonlyArray<AutomationRunStep>,
	{ path, pointer }: Extract<TemplatePart, { kind: "reference" }>,
): Json | undefined => {
	if (path[0] !== NODES_ROOT) {
		return findPath(
			{
				type: context.type,
				scheduled_at: context.scheduled_at,
				source: context.source,
				event: context.event,
				body: context.body,
				item: context.item ?? null,
				index: context.index ?? null,
			},
			path.slice(1),
			pointer,
		)
	}
	const step = steps.findLast(({ node }) => node === path[1])
	if (path[2] === "output") {
		return step?.output === undefined ? undefined : findPath(step.output, path.slice(3), pointer)
	}
	return path[2] === "answer" ? (step?.exit ?? undefined) : step?.probability
}

const lookup = (...reference: Parameters<typeof find>): Json => find(...reference) ?? null

function findPath(value: Json, path: ReadonlyArray<string>, pointer: boolean): Json | undefined {
	let current: Json | undefined = value
	for (const part of path) {
		if (current === undefined) {
			return undefined
		}
		if (isList(current)) {
			if (pointer && !/^(?:0|[1-9][0-9]*)$/u.test(part)) {
				return undefined
			}
			const index = Number(part)
			current = Number.isInteger(index) && index >= 0 ? current[index] : undefined
		} else if (isRecord(current) && Object.hasOwn(current, part)) {
			current = current[part]
		} else {
			return undefined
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

const resolveTemplate = (
	template: string,
	context: AutomationTriggerContext,
	steps: ReadonlyArray<AutomationRunStep>,
	allowLiteral = false,
): Json => {
	const parts = parseTemplate(template, allowLiteral)
	if (parts === null) {
		return allowLiteral ? template : null
	}
	const only = parts.length === 1 ? parts[0] : undefined
	if (only?.kind === "reference") {
		return lookup(context, steps, only)
	}
	return parts
		.map((part) => (part.kind === "text" ? part.text : textOf(lookup(context, steps, part))))
		.join("")
}

export const renderTemplate = (
	template: string,
	context: AutomationTriggerContext,
	steps: ReadonlyArray<AutomationRunStep> = [],
): string => textOf(resolveTemplate(template, context, steps))

/** Why a step cannot run: these templates read an output that was erased. A step kept without its output still has the reference. */
export const erasedOutputRead = (
	templates: ReadonlyArray<string>,
	steps: ReadonlyArray<AutomationRunStep>,
) => {
	const read = new Set(
		templates
			.flatMap((template) => parseTemplate(template, true) ?? [])
			.flatMap((part) =>
				part.kind === "reference" && part.path[0] === NODES_ROOT && part.path[2] === "output"
					? [part.path[1]]
					: [],
			),
	)
	return erasedOutput(steps, (node) => read.has(node))
}

const erasedOutput = (
	steps: ReadonlyArray<AutomationRunStep>,
	reads: (node: string) => boolean,
) => {
	const erased = steps.find(
		(step, index) =>
			step.stored_output !== undefined &&
			step.output === undefined &&
			reads(step.node) &&
			!steps.slice(index + 1).some(({ node }) => node === step.node),
	)
	return erased === undefined
		? undefined
		: {
				error_type: "workflow_output_erased",
				message: `The stored output of step "${erased.node}" was erased or is no longer kept.`,
				unrecoverable: false,
			}
}

const utf8 = new TextEncoder()

export const renderStartingMessage = (
	template: string,
	context: () => AutomationTriggerContext,
	steps: ReadonlyArray<AutomationRunStep>,
) => {
	const text = template.includes(OPEN)
		? textOf(resolveTemplate(template, context(), steps, true))
		: template
	return startingMessage(text)
}

/** A rendered starting message, or why a Session cannot start with it. */
export const startingMessage = (text: string) => {
	if (text.length === 0) {
		return {
			ok: false as const,
			error_type: "prompt_empty",
			message: "The step's prompt came out empty. Check the values it inserts.",
		}
	}
	if (text.length <= MAX_MESSAGE_TEXT_LENGTH) {
		return { ok: true as const, text }
	}
	return {
		ok: false as const,
		error_type: "prompt_too_long",
		message: `The rendered starting message has ${text.length} characters, more than the ${MAX_MESSAGE_TEXT_LENGTH} a message may have. Shorten the step's prompt or the values it inserts.`,
	}
}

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

const holds = (
	comparison: AutomationComparison,
	context: AutomationTriggerContext,
	steps: ReadonlyArray<AutomationRunStep>,
): boolean => {
	const value = resolveTemplate(comparison.value, context, steps)
	if (comparison.op === "exists") {
		return value !== null && value !== ""
	}
	if (comparison.to === undefined) {
		return false
	}
	if (comparison.op === "equals") {
		return value === comparison.to
	}
	if (comparison.op === "not_equals") {
		return value !== comparison.to
	}
	if (comparison.op === "contains") {
		return isList(value)
			? value.includes(comparison.to)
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
	steps: ReadonlyArray<AutomationRunStep> = [],
): boolean =>
	"all" in condition
		? condition.all.every((comparison) => holds(comparison, context, steps))
		: condition.any.some((comparison) => holds(comparison, context, steps))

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
		(probabilities[top] ?? 0) >= (question.sure_at ?? DEFAULT_CHOICE_SURE_AT) &&
		probabilities.every((value, index) => index === top || value !== probabilities[top])
		? option
		: UNSURE_EXIT
}

const decisionProbability = (
	question: AutomationQuestion,
	probabilities: ReadonlyArray<number>,
	exit: string,
) => {
	if (question.type === "choose") {
		return Math.max(...probabilities)
	}
	const positive = Math.min(
		1,
		question.type === "score"
			? sum(probabilities.slice(question.pass_at))
			: (probabilities[0] ?? 0),
	)
	if (exit === UNSURE_EXIT) {
		return Math.max(positive, 1 - positive)
	}
	return exit === "yes" || exit === "pass" ? positive : 1 - positive
}

const stepProbabilities = (question: AutomationQuestion, probabilities: ReadonlyArray<number>) => {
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

/** A question's answer from the decision model's probabilities, as a decide node records it. */
export const answerDecision = (
	question: AutomationQuestion,
	probabilities: ReadonlyArray<number>,
) => {
	const answer = decideExit(question, probabilities)
	return {
		answer,
		probability: decisionProbability(question, probabilities, answer),
		probabilities: stepProbabilities(question, probabilities),
	}
}

const targetsOf = (
	node: typeof AutomationNode.Encoded,
	includeRepeat = true,
): ReadonlyArray<string | null> => {
	if (node.type === "end" || (node.type === "agent" && node.then === undefined)) {
		return []
	}
	if (node.type === "if" || node.type === "decide") {
		return (
			node.repeat === undefined ? branchExits(node) : repeatExits(node, node.repeat, includeRepeat)
		).map(({ target }) => target)
	}
	return Object.values(node.then ?? {})
}

const inlineBranchesOf = (node: typeof AutomationNode.Encoded) =>
	node.type === "parallel"
		? Object.entries(node.branches).flatMap(([name, branch]) =>
				"start" in branch ? [{ name, start: branch.start }] : [],
			)
		: []

const argumentTemplates = (value: Json): ReadonlyArray<string> => {
	if (typeof value === "string") {
		return [value]
	}
	return typeof value === "object" && value !== null
		? Object.values<Json>(value).flatMap(argumentTemplates)
		: []
}

type EachNode = Extract<AutomationNode, { readonly type: "each" }>
type TransformNode = Extract<AutomationNode, { readonly type: "transform" }>
type ActionNode = EachNode["do"]
type ResourceNode = AutomationResourceNode | AutomationResourceAction

const conditionComparisons = (condition: AutomationCondition) =>
	"all" in condition ? condition.all : condition.any

const conditionsOf = (node: AutomationNode): ReadonlyArray<AutomationCondition> =>
	node.type === "if"
		? node.cases.map(({ when }) => when)
		: node.type === "transform" && node.operation.type === "filter"
			? [node.operation.where]
			: []

const repeatableRequest = (
	node: Extract<ActionNode | AutomationNode, { readonly type: "http" | "tool" }>,
) =>
	node.type === "http" ? node.method === "GET" || node.method === "HEAD" : node.idempotent === true

const isUnconfirmed = (type: string | undefined) => type?.endsWith("_outcome_unconfirmed") === true

const hasUnconfirmedAction = (steps: ReadonlyArray<AutomationRunStep>) =>
	steps.some(
		(step) =>
			isUnconfirmed(step.error?.type) ||
			step.script_calls?.some(({ error_type }) => isUnconfirmed(error_type)),
	)

const recoveryCanContinue = (
	graph: AutomationGraph,
	previous: ReadonlyArray<AutomationRunStep>,
	start: string | null,
) => {
	const completed = new Set(previous.map((step) => step.node))
	const reached = new Set<string>()
	const pending: Array<string | null> = [start]
	while (pending.length > 0) {
		const id = pending.pop()
		if (id === undefined || id === null || reached.has(id)) {
			continue
		}
		if (completed.has(id) || !Object.hasOwn(graph.nodes, id)) {
			return false
		}
		reached.add(id)
		const next = graph.nodes[id]
		if (next !== undefined) {
			pending.push(...targetsOf(next), ...inlineBranchesOf(next).map(({ start }) => start))
		}
	}
	return true
}

export function workflowRecoveryPoint(
	graph: AutomationGraph,
	steps: ReadonlyArray<AutomationRunStep>,
): { readonly node: string; readonly position: number } | undefined {
	const failed = steps.at(-1)
	if (failed === undefined || failed.exit !== "error" || (failed.visit ?? 1) !== 1) {
		return undefined
	}
	const node = Object.hasOwn(graph.nodes, failed.node) ? graph.nodes[failed.node] : undefined
	if (
		node?.type !== failed.type ||
		(node.type !== "http" && node.type !== "tool") ||
		node.guard !== undefined ||
		node.then.error !== null ||
		!repeatableRequest(node)
	) {
		return undefined
	}
	return hasUnconfirmedAction(steps) || !recoveryCanContinue(graph, steps.slice(0, -1), failed.node)
		? undefined
		: { node: failed.node, position: steps.length }
}

const templatesOf = (node: AutomationNode | ActionNode): ReadonlyArray<string> => {
	if (node.type === "wait" || node.type === "code") {
		return []
	}
	if (node.type === "agent") {
		const source = node.criteria?.source
		return [
			...(node.prompt === undefined ? [] : [node.prompt]),
			...(source === undefined ? [] : [source.artifact_id, source.path, source.revision_prompt]),
		]
	}
	if (node.type === "end") {
		return node.result === undefined ? [] : [node.result]
	}
	if (node.type === "each") {
		return [node.items, ...templatesOf(node.do)]
	}
	if (node.type === "transform") {
		return [
			node.items,
			...(node.operation.type === "map"
				? argumentTemplates(node.operation.fields)
				: conditionComparisons(node.operation.where).map(({ value }) => value)),
		]
	}
	if (node.type === "model") {
		return [node.prompt]
	}
	if (node.type === "consolidate") {
		return []
	}
	if (node.type === "batch") {
		return [node.items, node.prompt]
	}
	if (node.type === "run") {
		return argumentTemplates(node.input ?? null)
	}
	if (node.type === "parallel") {
		return Object.values(node.branches).flatMap((branch) =>
			"start" in branch ? [] : argumentTemplates(branch.input ?? null),
		)
	}
	if (node.type === "tool") {
		return argumentTemplates(node.arguments)
	}
	if (node.type === "approve") {
		return [node.message]
	}
	if (node.type === "memory") {
		const common = [node.memory_store_id, node.path]
		if (node.action === "delete") {
			return [...common, node.expected_content_sha256]
		}
		if (node.action === "write") {
			return [
				...common,
				node.content,
				...(node.precondition.type === "content_sha256" ? [node.precondition.content_sha256] : []),
			]
		}
		return common
	}
	if (node.type === "file") {
		return node.action === "read" ? [node.file_id] : [node.name, node.mime_type, node.content]
	}
	if (node.type === "artifact") {
		return node.action === "read"
			? [node.artifact_id, node.path]
			: [
					node.artifact_id,
					...(typeof node.expected_version === "string" ? [node.expected_version] : []),
					...node.files.flatMap(({ path, content }) => [path, content]),
				]
	}
	if (node.type === "sessions") {
		return [node.agent_id]
	}
	if (node.type === "message") {
		return [node.session_id, node.text]
	}
	if (node.type === "http") {
		return [
			node.url,
			...Object.values(node.headers ?? {}),
			...(node.body === undefined ? [] : [node.body]),
		]
	}
	return node.type === "decide"
		? [node.input]
		: node.cases.flatMap(({ when }) =>
				conditionComparisons(when).map((comparison) => comparison.value),
			)
}

/**
 * The references a visited step reads that name no field of the trigger, the item or an earlier
 * output. One that finds null or empty text is not listed, nor is a value an exists condition asks
 * about. A field of the item is listed when none of the step's items has it.
 */
export const absentReferences = (
	graph: AutomationGraph,
	context: AutomationTriggerContext,
	visits: ReadonlyArray<{
		readonly node: string
		readonly steps: ReadonlyArray<AutomationRunStep>
	}>,
	{ startingMessage, item }: { readonly startingMessage?: string; readonly item?: number } = {},
): ReadonlyArray<{ readonly node: string; readonly path: string }> => {
	const absent = new Map<string, { readonly node: string; readonly path: string }>()
	for (const { node: id, steps } of visits) {
		const node = graph.nodes[id]
		if (node === undefined) {
			continue
		}
		const asked = new Set(
			conditionsOf(node)
				.flatMap(conditionComparisons)
				.flatMap(({ op, value }) => (op === "exists" ? [value] : [])),
		)
		const inherited =
			(node.type === "agent" || node.type === "batch") && node.prompt === undefined
				? startingMessage
				: undefined
		const list = "items" in node ? resolveTemplate(node.items, context, steps) : null
		const items = isList(list) ? (item === undefined ? list : list.slice(item - 1, item)) : []
		for (const template of [
			...templatesOf(node).filter((value) => !asked.has(value)),
			...(inherited === undefined ? [] : [inherited]),
		]) {
			for (const part of parseTemplate(template, true) ?? []) {
				if (part.kind !== "reference") {
					continue
				}
				const readsItem = part.path[0] === TRIGGER_ROOT && part.path[1] === "item"
				const contexts = readsItem ? items.map((value) => ({ ...context, item: value })) : [context]
				if (
					contexts.length > 0 &&
					contexts.every((candidate) => find(candidate, steps, part) === undefined)
				) {
					absent.set(JSON.stringify([id, part.written]), { node: id, path: part.written })
				}
			}
		}
	}
	return [...absent.values()]
}

const comparisonProblems = (id: string, node: AutomationNode): ReadonlyArray<string> => {
	return conditionsOf(node).flatMap((condition) =>
		conditionComparisons(condition).flatMap((comparison) => {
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

const TYPES_WITHOUT_OUTPUT: ReadonlySet<AutomationNode["type"]> = new Set([
	"if",
	"decide",
	"wait",
	"approve",
])

const templateProblems = (
	label: string,
	template: string,
	graph: AutomationGraph,
	allowLiteral = false,
) => {
	const parts = parseTemplate(template, allowLiteral)
	if (parts === null) {
		return [
			`${label}: use {{trigger.…}} (the item of an each, batch or transform step is {{trigger.item}}), {{nodes.<id>.answer}}, {{nodes.<id>.probability}} or {{nodes.<id>.output}}.`,
		]
	}
	return parts.flatMap((part) => {
		if (part.kind === "text" || part.path[0] !== NODES_ROOT) {
			return []
		}
		const id = part.path[1] ?? ""
		const node = Object.hasOwn(graph.nodes, id) ? graph.nodes[id] : undefined
		if (node === undefined) {
			return [`${label}: "${id}" is not a node.`]
		}
		return part.path[2] === "output" && TYPES_WITHOUT_OUTPUT.has(node.type)
			? [
					`${label}: "${id}" is a step of type ${node.type}, which has no output. {{nodes.${id}.answer}} is the exit it took.`,
				]
			: []
	})
}

const PRIVATE_HTTP_HEADERS = new Set([
	"authorization",
	"proxy-authorization",
	"cookie",
	"host",
	"content-length",
	"transfer-encoding",
	"connection",
	"x-checkfu-credential",
])

export const isReservedWorkflowHttpHeader = (name: string): boolean =>
	PRIVATE_HTTP_HEADERS.has(name.toLowerCase())

const httpProblems = (id: string, node: AutomationNode | ActionNode): ReadonlyArray<string> => {
	if (node.type !== "http") {
		return []
	}
	const names = Object.keys(node.headers ?? {}).map((name) => name.toLowerCase())
	const problems = names
		.filter((name) => PRIVATE_HTTP_HEADERS.has(name))
		.map(
			(name) => `${id}: header ${name} cannot be set. Use a vault credential for authentication.`,
		)
	if (names.length > 32 || new Set(names).size !== names.length) {
		problems.push(`${id}: set at most 32 unique header names.`)
	}
	if ((node.method === "GET" || node.method === "HEAD") && node.body !== undefined) {
		problems.push(`${id}: ${node.method} takes no request body.`)
	}
	return problems
}

export const isWorkflowListReference = (template: string): boolean => {
	const parts = parseTemplate(template)
	return parts?.length === 1 && parts[0]?.kind === "reference"
}

const connectionPrefix = "connection:"

export const resolveWorkflowToolUrl = (
	url: string,
	connections: AutomationGraph["connections"],
) => {
	if (!url.startsWith(connectionPrefix)) {
		return url
	}
	const name = url.slice(connectionPrefix.length)
	return connections !== undefined && Object.hasOwn(connections, name)
		? connections[name]
		: undefined
}

const connectionProblems = (
	id: string,
	node: typeof AutomationNode.Encoded,
	connections: AutomationGraph["connections"],
) => {
	const action = node.type === "each" ? node.do : node
	const problem = (label: string, url: string) =>
		resolveWorkflowToolUrl(url, connections) === undefined
			? [`${label}: declare the connection "${url.slice(connectionPrefix.length)}".`]
			: []
	if (action.type === "tool") {
		return problem(id, action.target.url)
	}
	return action.type === "code"
		? Object.entries(action.tools ?? {}).flatMap(([name, { target }]) =>
				problem(`${id}.${name}`, target.url),
			)
		: []
}

export const firstWorkflowConnectionProblem = ({
	nodes,
	connections,
}: typeof AutomationGraph.Encoded) => {
	for (const [id, node] of Object.entries(nodes)) {
		const issue = connectionProblems(id, node, connections)[0]
		if (issue !== undefined) {
			return issue
		}
	}
	return undefined
}

const eachProblems = (id: string, node: AutomationNode): ReadonlyArray<string> => {
	if (node.type !== "each") {
		return []
	}
	if (!isWorkflowListReference(node.items)) {
		return [`${id}: items must be a single reference to a list.`]
	}
	if (node.do.type === "sessions" && (node.concurrency ?? 1) !== 1) {
		return [`${id}: list Sessions with a concurrency of 1 to advance their cursor in order.`]
	}
	if (node.do.type === "run" && (node.concurrency ?? 1) !== 1) {
		return [`${id}: run each child with a concurrency of 1.`]
	}
	return [...httpProblems(id, node.do), ...resourceProblems(id, node.do)]
}

const transformProblems = (id: string, node: AutomationNode): ReadonlyArray<string> => {
	if (node.type !== "transform") {
		return []
	}
	const problems = isWorkflowListReference(node.items)
		? []
		: [`${id}: items must be a single reference to a list.`]
	if (node.operation.type === "map") {
		for (const [field, value] of Object.entries(node.operation.fields)) {
			if (typeof value === "string" && value.includes(OPEN) && !isWorkflowListReference(value)) {
				problems.push(`${id}: mapped field "${field}" needs a literal or a single reference.`)
			}
		}
	}
	return problems
}

const scriptProblems = (id: string, node: AutomationNode): ReadonlyArray<string> => {
	const script = node.type === "each" ? node.do : node
	if (script.type !== "code") {
		return []
	}
	const tools = Object.values(script.tools ?? {})
	if (tools.length > 0) {
		const attempts = Math.max(1, ...tools.map((tool) => tool.retry?.max_attempts ?? 1))
		return node.type === "each" &&
			(node.max_items ?? MAX_AUTOMATION_EACH_ITEMS) *
				(script.max_calls ?? DEFAULT_AUTOMATION_SCRIPT_CALLS) *
				attempts >
				MAX_AUTOMATION_EACH_SCRIPT_CALLS
			? [
					`${id}: lower the item limit or the per-script call limit to allow at most ${MAX_AUTOMATION_EACH_SCRIPT_CALLS} calls in the step.`,
				]
			: []
	}
	return [
		...((script.timeout ?? 0) > MAX_AUTOMATION_CODE_TIMEOUT_SECONDS
			? [
					`${id}: set a script timeout of at most ${MAX_AUTOMATION_CODE_TIMEOUT_SECONDS} seconds or declare a script tool.`,
				]
			: []),
		...(script.max_calls === undefined
			? []
			: [`${id}: declare a script tool before setting max_calls.`]),
	]
}

const retryProblems = (id: string, node: AutomationNode): ReadonlyArray<string> => {
	const action = node.type === "each" ? node.do : node
	switch (action.type) {
		case "http":
			return action.retry === undefined || repeatableRequest(action)
				? []
				: [`${id}: only GET and HEAD requests can retry.`]
		case "tool":
			return action.retry === undefined || repeatableRequest(action)
				? []
				: [`${id}: declare the tool idempotent before enabling retries.`]
		case "code":
			return Object.entries(action.tools ?? {}).flatMap(([name, tool]) =>
				tool.retry === undefined || tool.idempotent === true
					? []
					: [`${id}: declare the script tool ${name} idempotent before enabling retries.`],
			)
		default:
			return []
	}
}

const guardProblems = (id: string, node: AutomationNode): ReadonlyArray<string> => {
	if (node.type !== "http" && node.type !== "code" && node.type !== "tool") {
		return []
	}
	const problems: Array<string> = []
	if (node.guard !== undefined && node.then.refused === undefined) {
		problems.push(`${id}: wire the "refused" exit for the guard.`)
	}
	if (node.guard === undefined && node.then.refused !== undefined) {
		problems.push(`${id}: the "refused" exit requires a guard.`)
	}
	return problems
}

const agentProblems = (id: string, node: AutomationNode): ReadonlyArray<string> => {
	if (node.type !== "agent") {
		return []
	}
	if (node.criteria !== undefined && node.then?.not_met === undefined) {
		return [`${id}: wire the "not_met" exit when using criteria.`]
	}
	const source = node.criteria?.source
	if (
		source !== undefined &&
		!hasWorkflowTemplateReference(source.path) &&
		!Schema.is(ArtifactPath)(source.path)
	) {
		return [`${id}: use a criteria path relative to the Artifact root.`]
	}
	return node.criteria === undefined && node.then?.not_met !== undefined
		? [`${id}: the "not_met" exit requires criteria.`]
		: []
}

const graphOrder = (graph: typeof AutomationGraph.Encoded) => {
	const reached = new Set<string>()
	const open = new Set<string>()
	const finished: Array<string> = []
	let cyclic = false
	const visit = (id: string): void => {
		if (open.has(id)) {
			cyclic = true
			return
		}
		if (reached.has(id) || !Object.hasOwn(graph.nodes, id)) {
			return
		}
		const node = graph.nodes[id]
		if (node === undefined) {
			return
		}
		reached.add(id)
		open.add(id)
		const targets = [...targetsOf(node, false), ...inlineBranchesOf(node).map(({ start }) => start)]
		for (const target of targets) {
			if (target !== null) {
				visit(target)
			}
		}
		open.delete(id)
		finished.push(id)
	}
	visit(graph.start)
	return { order: finished.toReversed(), reached, cyclic }
}

const previousNodes = (graph: typeof AutomationGraph.Encoded, order: ReadonlyArray<string>) => {
	const paths = new Map<string, ReadonlySet<string>>([[graph.start, new Set()]])
	const reach = (target: string, through: ReadonlySet<string>) => {
		const previous = paths.get(target)
		paths.set(
			target,
			previous === undefined
				? through
				: new Set([...previous].filter((ancestor) => through.has(ancestor))),
		)
	}
	for (const id of order) {
		const node = graph.nodes[id]
		if (node === undefined) {
			continue
		}
		const prior = paths.get(id) ?? new Set<string>()
		const through = new Set([...prior, id])
		for (const target of targetsOf(node, false)) {
			if (target !== null) {
				reach(target, through)
			}
		}
		for (const { start } of inlineBranchesOf(node)) {
			reach(start, prior)
		}
	}
	return paths
}

export const workflowInputsBefore = (
	graph: typeof AutomationGraph.Encoded,
	node: string,
): ReadonlyArray<string> => {
	const { order, reached, cyclic } = graphOrder(graph)
	return cyclic || !reached.has(node) ? [] : [...(previousNodes(graph, order).get(node) ?? [])]
}

const serialRegion = (graph: typeof AutomationGraph.Encoded, start: string) => {
	const members = new Set<string>()
	const pending = [start]
	for (const id of pending) {
		const node = graph.nodes[id]
		if (members.has(id) || node === undefined) {
			continue
		}
		members.add(id)
		for (const target of targetsOf(node, false)) {
			if (target !== null) {
				pending.push(target)
			}
		}
	}
	return members
}

interface InlineBranchLocation {
	readonly fork: string
	readonly name: string
}

const inlineOwnership = (graph: typeof AutomationGraph.Encoded) => {
	const branches = Object.entries(graph.nodes).flatMap(([fork, node]) =>
		inlineBranchesOf(node).map(({ name, start }) => ({ fork, name, start })),
	)
	const scopes = new Map<string, InlineBranchLocation>()
	const problems: Array<string> = []
	if (branches.length === 0) {
		return { scopes, problems }
	}
	const root = serialRegion(graph, graph.start)
	const owned = branches.map((branch) => ({
		...branch,
		members: serialRegion(graph, branch.start),
	}))
	for (const branch of owned) {
		const scope = { fork: branch.fork, name: branch.name }
		for (const id of branch.members) {
			if (root.has(id) || owned.some((other) => other !== branch && other.members.has(id))) {
				problems.push(`${branch.fork}: branch "${branch.name}" cannot share node "${id}".`)
			}
			scopes.set(id, scope)
		}
	}
	return { scopes, problems }
}

export const workflowOutputBranches = (
	graph: typeof AutomationGraph.Encoded,
	nodes: ReadonlyArray<string>,
): ReadonlyArray<InlineBranchLocation> => {
	if (nodes.length === 0) {
		return []
	}
	const { scopes } = inlineOwnership(graph)
	const branches = new Set<InlineBranchLocation>()
	for (const node of nodes) {
		let branch = scopes.get(node)
		while (branch !== undefined && !branches.has(branch)) {
			branches.add(branch)
			branch = scopes.get(branch.fork)
		}
	}
	return [...branches]
}

const unavailableReferences = (
	label: string,
	template: string,
	available: ReadonlySet<string>,
	allowLiteral = false,
) =>
	(parseTemplate(template, allowLiteral) ?? []).flatMap((part) => {
		if (part.kind !== "reference" || part.path[0] !== NODES_ROOT || part.path[1] === undefined) {
			return []
		}
		const id = part.path[1]
		return available.has(id)
			? []
			: [`${label}: "${id}" must run before this reference on every path.`]
	})

type DefaultResources = { readonly agent_id: string | null; readonly environment_id: string | null }

const agentDefaultProblems = (
	id: string,
	node: AutomationNode,
	defaults: DefaultResources,
	startingMessage: string | undefined,
): ReadonlyArray<string> =>
	node.type !== "agent" && node.type !== "batch"
		? []
		: [
				...(node.agent === undefined && (defaults.agent_id === null || defaults.agent_id === "")
					? [`${id}: choose an Agent for this node or set a default Agent.`]
					: []),
				...(node.environment_id === undefined &&
				(defaults.environment_id === null || defaults.environment_id === "")
					? [
							`${id}: choose an Environment for this node, or set the automation's default Environment (environment_id). An automation does not use the workspace's default Environment.`,
						]
					: []),
				...(node.prompt === undefined && (startingMessage === undefined || startingMessage === "")
					? [`${id}: write a prompt for this node or set a default prompt.`]
					: []),
			]

/** The version an Artifact save expects, once its template is resolved. Undefined when that is not a whole number from 1. */
export const expectedArtifactVersion = (value: number | string): number | undefined => {
	const version = Number(value)
	return Number.isSafeInteger(version) && version > 0 && String(version) === String(value)
		? version
		: undefined
}

const TEXT_APPLICATION_TYPES: ReadonlySet<string> = new Set([
	"application/json",
	"application/xml",
	"application/yaml",
	"application/javascript",
])

export const isWorkflowTextType = (contentType: string): boolean => {
	const mediaType = contentType.split(";", 1)[0]?.toLowerCase() ?? ""
	return mediaType.startsWith("text/") || TEXT_APPLICATION_TYPES.has(mediaType)
}

const resourceProblems = (id: string, node: AutomationNode | ActionNode): ReadonlyArray<string> => {
	const problems: Array<string> = []
	const validate = (value: string, valid: (value: string) => boolean, message: string) => {
		if (!hasWorkflowTemplateReference(value) && !valid(value)) {
			problems.push(`${id}: ${message}`)
		}
	}
	if (node.type === "memory") {
		validate(node.path, Schema.is(MemoryPath), "use an absolute Memory path.")
		const hash =
			node.action === "delete"
				? node.expected_content_sha256
				: node.action === "write" && node.precondition.type === "content_sha256"
					? node.precondition.content_sha256
					: undefined
		if (hash !== undefined) {
			validate(hash, Schema.is(ContentSha256), "use a SHA-256 content checksum.")
		}
	}
	if (node.type === "file" && node.action === "write") {
		validate(node.name, Schema.is(FileName), "use a file name without a folder.")
		validate(
			node.mime_type,
			(type) => Schema.is(ArtifactContentType)(type) && isWorkflowTextType(type),
			"use a text content type, such as text/markdown or application/json.",
		)
	}
	if (node.type === "artifact") {
		for (const path of node.action === "read" ? [node.path] : node.files.map(({ path }) => path)) {
			validate(path, Schema.is(ArtifactPath), "use a path relative to the Artifact root.")
		}
		if (node.action === "save") {
			validate(
				String(node.expected_version),
				(version) => expectedArtifactVersion(version) !== undefined,
				"use a whole number as the expected version, or a template that resolves to one.",
			)
		}
	}
	return problems
}

export const graphProblems = (
	graph: AutomationGraph,
	startingMessage?: string,
	defaults?: DefaultResources,
): ReadonlyArray<string> => {
	const ids = Object.keys(graph.nodes)
	const problems: Array<string> = []
	if (ids.length > MAX_AUTOMATION_NODES) {
		problems.push(`An automation holds at most ${MAX_AUTOMATION_NODES} nodes.`)
	}
	if (!Object.hasOwn(graph.nodes, graph.start)) {
		problems.push(`start names "${graph.start}", which is not a node.`)
	}
	for (const [id, node] of Object.entries(graph.nodes)) {
		for (const target of [
			...targetsOf(node),
			...inlineBranchesOf(node).map(({ start }) => start),
		]) {
			if (target !== null && !Object.hasOwn(graph.nodes, target)) {
				problems.push(`${id}: "${target}" is not a node.`)
			}
		}
		problems.push(
			...templatesOf(node).flatMap((template) => templateProblems(id, template, graph)),
			...comparisonProblems(id, node),
			...decideProblems(id, node),
			...httpProblems(id, node),
			...eachProblems(id, node),
			...transformProblems(id, node),
			...connectionProblems(id, node, graph.connections),
			...(node.type === "model" &&
			node.output_schema !== undefined &&
			!isWorkflowOutputSchema(node.output_schema)
				? [`${id}: give a closed JSON output schema with required properties.`]
				: []),
			...scriptProblems(id, node),
			...retryProblems(id, node),
			...guardProblems(id, node),
			...agentProblems(id, node),
			...resourceProblems(id, node),
			...(defaults === undefined ? [] : agentDefaultProblems(id, node, defaults, startingMessage)),
		)
	}
	if (startingMessage !== undefined) {
		problems.push(...templateProblems("Starting message", startingMessage, graph, true))
	}
	if (problems.length > 0) {
		return problems
	}
	const { order, reached, cyclic } = graphOrder(graph)
	if (cyclic) {
		return ["A node cannot lead back to itself."]
	}
	const unreachable = ids.filter((id) => !reached.has(id))
	if (unreachable.length > 0) {
		return unreachable.map((id) => `${id}: nothing leads to this node.`)
	}
	const ownership = inlineOwnership(graph)
	if (ownership.problems.length > 0) {
		return ownership.problems
	}
	const agents = ids.filter((id) => graph.nodes[id]?.type === "agent")
	const paths = previousNodes(graph, order)
	for (const [id, node] of Object.entries(graph.nodes)) {
		const prior = paths.get(id) ?? new Set<string>()
		if ((node.type === "if" || node.type === "decide") && node.repeat !== undefined) {
			const edge = branchExits(node).find(({ name }) => name === node.repeat?.exit)
			if (
				edge?.target === undefined ||
				edge.target === null ||
				ownership.scopes.get(edge.target) !== ownership.scopes.get(id) ||
				(edge.target !== id && !prior.has(edge.target))
			) {
				problems.push(
					`${id}: the repeated exit must point back to a node that always precedes this step, or to this step itself.`,
				)
			}
		}
		problems.push(
			...templatesOf(node).flatMap((template) => unavailableReferences(id, template, prior)),
		)
	}
	if (startingMessage !== undefined && agents.length > 0) {
		const inheriting = agents.filter((id) => {
			const node = graph.nodes[id]
			return node?.type === "agent" && node.prompt === undefined
		})
		const shared = new Set(
			ids.filter((id) => inheriting.every((target) => paths.get(target)?.has(id) === true)),
		)
		problems.push(...unavailableReferences("Starting message", startingMessage, shared, true))
	}
	return problems
}

export const decodeGraph = (text: string | undefined): Option.Option<AutomationGraph> =>
	text === undefined || text === "" ? Option.some(DEFAULT_GRAPH) : decodeGraphJson(text)

export const encodeGraph = (graph: AutomationGraph): string | undefined =>
	Option.getOrUndefined(Option.filter(encodeGraphJson(graph), fitsGraphText))

export const isDefaultGraph = (graph: AutomationGraph): boolean =>
	encodeGraph(graph) === encodeGraph(DEFAULT_GRAPH)

export const decodeRunSteps = (text: string | undefined): ReadonlyArray<AutomationRunStep> =>
	text === undefined ? [] : Option.getOrElse(decodeStepsJson(text), () => [])

const parseBody = Schema.decodeOption(Schema.fromJsonString(Schema.Json))

export const automationTriggerType = (
	source: string | null,
	fallback: AutomationTriggerContext["type"],
): AutomationTriggerContext["type"] =>
	source === "platform" || source === "poll"
		? source
		: source === null || source === "manual"
			? fallback
			: "incoming"

export const triggerContext = (fired: {
	readonly trigger: "schedule" | "manual" | "platform" | "poll"
	readonly scheduled_at: number | null
	readonly delivery?: AutomationDelivery | undefined
}): AutomationTriggerContext => {
	const parsed = fired.delivery === undefined ? Option.none() : parseBody(fired.delivery.body)
	const source = fired.delivery?.source ?? null
	return {
		type: automationTriggerType(source, fired.trigger),
		scheduled_at: fired.scheduled_at === null ? null : new Date(fired.scheduled_at).toISOString(),
		source,
		event: fired.delivery?.event ?? null,
		body: Option.getOrElse(parsed, () => fired.delivery?.body ?? null),
	}
}

export interface JudgmentFailure {
	readonly error_type: string
	readonly message: string
	readonly unrecoverable: boolean
}

const GraphOutcomeCheckpoint = Schema.Union([
	Schema.Struct({
		kind: Schema.Literals(["agent", "ended", "waiting", "cancelled"]),
	}),
	Schema.Struct({
		kind: Schema.Literal("completed"),
		result: Schema.optionalKey(AutomationResultText),
	}),
	Schema.Struct({
		kind: Schema.Literal("failed"),
		error_type: Schema.String,
		message: Schema.String,
		unrecoverable: Schema.Boolean,
	}),
])
export type GraphOutcome = typeof GraphOutcomeCheckpoint.Type & {
	readonly steps: ReadonlyArray<AutomationRunStep>
	readonly action?: AutomationToolPreview
	readonly http_request?: AutomationHttpPreview
}

const JUDGMENT_INVALID = "judgment_invalid"
const GRAPH_UNUSABLE = "graph_unusable"
const WORKFLOW_DEADLINE = {
	error_type: "workflow_deadline",
	message:
		"The run took longer than a run may: 24 hours, plus its longest wait or child timeout. Shorten its steps or split the workflow.",
	unrecoverable: false,
} as const
const WORKFLOW_BUDGET_EXCEEDED = {
	error_type: "budget_exceeded",
	message:
		"One of the run's requests took a budget's spend to twice its limit, so the run was stopped.",
	unrecoverable: false,
} as const

interface JudgmentAnswer {
	readonly probabilities: ReadonlyArray<number>
	readonly input_tokens?: number
}

export type RenderedAutomationHttp = Pick<
	AutomationHttpNode,
	"method" | "credential" | "body" | "url" | "retry"
> & {
	readonly headers: ReadonlyArray<readonly [string, string]>
}

interface RenderedAutomationWait {
	readonly kind: "delay" | "approval" | "signal"
	readonly seconds: number
	readonly message: string | null
}

interface RenderedAutomationChild {
	readonly automation_id: AutomationId
	readonly body: string
	readonly timeout: number
}

/** How a batch step ended: every item's outcome counted, or why it could not go on. */
export type AutomationBatchResult =
	| {
			readonly exit: "out"
			readonly output: {
				readonly items: number
				readonly done: number
				readonly failed: number
			}
	  }
	| { readonly exit: "error"; readonly error: { readonly type: string; readonly message: string } }

interface AutomationAgentResult {
	readonly exit: "done" | "needs_action" | "error" | "not_met"
	readonly session_id?: SessionId
	readonly agent?: AutomationRunStep["agent"]
	readonly output?: string
	readonly error?: { readonly type: string; readonly message: string }
	readonly criteria?: AutomationRunStep["criteria"]
}

type WorkflowActionResult = WorkflowCodeOutput & {
	readonly stored_output?: NonNullable<AutomationRunStep["stored_output"]>
	readonly item_exits?: NonNullable<AutomationRunStep["item_exits"]>
}

type ResourceExit = "out" | "missing" | "conflict" | "none"
type ResourceResult = WorkflowActionResult & { readonly exit: ResourceExit }

export const hasWorkflowTemplateReference = (value: string): boolean =>
	(parseTemplate(value) ?? []).some((part) => part.kind === "reference")

export const isWorkflowResource = <Node extends AutomationNode | ActionNode>(
	node: Node,
): node is Extract<Node, { readonly type: ResourceNode["type"] }> =>
	node.type === "memory" ||
	node.type === "file" ||
	node.type === "artifact" ||
	node.type === "sessions" ||
	node.type === "message"

const decodeResourceNode = Schema.decodeUnknownResult(AutomationResourceNode)
const schemaIssues = SchemaIssue.makeFormatterStandardSchemaV1()

const renderResource = (node: ResourceNode, render: (value: string) => string) => {
	switch (node.type) {
		case "memory": {
			const path = render(node.path)
			const memory_store_id = render(node.memory_store_id)
			if (node.action === "write") {
				const precondition =
					node.precondition.type === "absent"
						? node.precondition
						: { ...node.precondition, content_sha256: render(node.precondition.content_sha256) }
				return { ...node, path, memory_store_id, precondition, content: render(node.content) }
			}
			return node.action === "delete"
				? {
						...node,
						path,
						memory_store_id,
						expected_content_sha256: render(node.expected_content_sha256),
					}
				: { ...node, path, memory_store_id }
		}
		case "file":
			return node.action === "read"
				? { ...node, file_id: render(node.file_id) }
				: {
						...node,
						name: render(node.name),
						mime_type: render(node.mime_type),
						content: render(node.content),
					}
		case "artifact": {
			const artifact_id = render(node.artifact_id)
			return node.action === "read"
				? { ...node, artifact_id, path: render(node.path) }
				: {
						...node,
						artifact_id,
						expected_version:
							typeof node.expected_version === "string"
								? render(node.expected_version)
								: node.expected_version,
						files: node.files.map(({ path, content }) => ({
							path: render(path),
							content: render(content),
						})),
					}
		}
		case "sessions":
			return { ...node, agent_id: render(node.agent_id) }
		case "message":
			return { ...node, session_id: render(node.session_id), text: render(node.text) }
	}
}

const invalidResourceInput = (field: unknown) =>
	({
		error_type: "workflow_resource_input_invalid",
		message: `The step's ${typeof field === "string" ? field : "input"} came out empty or invalid. Check the values it inserts.`,
		unrecoverable: false,
	}) satisfies JudgmentFailure

const resourceRequest = (
	node: ResourceNode,
	delivery: AutomationTriggerContext,
	steps: ReadonlyArray<AutomationRunStep>,
) =>
	Result.mapError(
		decodeResourceNode({
			...renderResource(node, (value) => renderTemplate(value, delivery, steps)),
			then: node.then ?? { out: null, error: null, missing: null, conflict: null, none: null },
		}),
		({ issue }) => invalidResourceInput(schemaIssues(issue).issues[0]?.path?.[0]),
	)

export const WORKFLOW_PARKED: unique symbol = Symbol.for(
	"@checkfu/domain/Automation/WorkflowParked",
)
export type WorkflowParked = { readonly [WORKFLOW_PARKED]: true }
export const isWorkflowParked = (value: unknown): value is WorkflowParked =>
	typeof value === "object" && value !== null && WORKFLOW_PARKED in value

export type AutomationGuardSnapshot = Omit<NonNullable<AutomationRunStep["guard"]>, "approval">

interface AutomationWaitContext {
	readonly startedAt: number
	readonly guard?: AutomationGuardSnapshot
}

interface AutomationChildContext {
	readonly node: string
	readonly visit: number
	readonly startedAt: number
	readonly itemIndex?: number
	readonly priorItems?: ReadonlyArray<Result.Result<EachItemResult, WorkflowActionFailure>>
}

interface InlineWorkflowBranch {
	readonly activity: string
	readonly name: string
	readonly start: string
	readonly position: number
	readonly branch: number
	readonly expected: number
}

type WorkflowBranchJoin<R> = Effect.Effect<
	{
		readonly join: Effect.Effect<Json | WorkflowParked, JudgmentFailure, R>
		readonly branch_id?: string
		readonly child_run_id?: string
	},
	JudgmentFailure,
	R
>

type BranchExit = "out" | "error"
type ParallelFailure = JudgmentFailure & {
	readonly branch_exits: Readonly<Record<string, BranchExit>>
	readonly branch_runs?: Readonly<Record<string, string>>
	readonly reused_branches?: ReadonlyArray<string>
	readonly completed?: Pick<WorkflowActionResult, "output" | "stored_output">
}

/** A branch that finished in the run this one resumes. */
interface SettledBranch {
	readonly output: Json
	readonly branch_id?: string
}

export interface AutomationEffects<R> {
	readonly priorSteps?: ReadonlyArray<AutomationRunStep>
	/** The last prior step was the run's last, so only its outcome is left to answer. */
	readonly ended?: boolean
	readonly stepPositionOffset?: number
	readonly reserveSteps?: (activity: string, count: number) => Effect.Effect<boolean, never, R>
	readonly resource?: (
		id: string,
		step: string,
		node: AutomationResourceNode,
	) => Effect.Effect<ResourceResult, JudgmentFailure, R>
	readonly model?: (
		id: string,
		request: WorkflowModelRequest,
	) => Effect.Effect<
		WorkflowActionResult & Pick<AutomationRunStep, "input_tokens" | "output_tokens">,
		JudgmentFailure,
		R
	>
	/** Folds what an Agent's Sessions said since the last run into a notes file. */
	readonly consolidate?: (
		id: string,
		node: Extract<AutomationNode, { readonly type: "consolidate" }>,
	) => Effect.Effect<
		WorkflowActionResult &
			Pick<AutomationRunStep, "input_tokens" | "output_tokens"> & {
				readonly exit: "out" | "none" | "conflict"
			},
		JudgmentFailure,
		R
	>
	readonly recordToolCalls?: boolean
	readonly storeOutput?: (
		id: string,
		output: Json,
	) => Effect.Effect<AutomationRunStep["stored_output"], JudgmentFailure, R>
	readonly startStep: (position: number) => Effect.Effect<AutomationStepStart, never, R>
	readonly finishStep: (
		position: number,
		startedAt: number,
		step: AutomationRunStep,
		/** The node the run goes on to, or null when this was its last. Undefined when it is neither. */
		next: string | null | undefined,
	) => Effect.Effect<AutomationRunStep, never, R>
	/** Spreads items over Sessions; parked while some still run, and driven again from this step. */
	readonly batch?: (
		id: string,
		node: Extract<AutomationNode, { readonly type: "batch" }>,
		items: ReadonlyArray<Json>,
		prompt: (index: number) => string,
		steps: ReadonlyArray<AutomationRunStep>,
		visit: number,
	) => Effect.Effect<AutomationBatchResult | WorkflowParked, never, R>
	/** Parked while its turn runs on, when the run is driven again from this step. */
	readonly agent: (
		id: string,
		node: Extract<AutomationNode, { readonly type: "agent" }>,
		steps: ReadonlyArray<AutomationRunStep>,
		visit: number,
	) => Effect.Effect<AutomationAgentResult | WorkflowParked, never, R>
	readonly wait: (
		id: string,
		request: RenderedAutomationWait,
		visit: number,
		context?: AutomationWaitContext,
	) => Effect.Effect<AutomationWaitResolution | WorkflowParked, never, R>
	readonly resumeGuard?: (
		id: string,
		visit: number,
	) =>
		| {
				readonly guard: AutomationGuardSnapshot
				readonly resolution: AutomationWaitResolution
		  }
		| undefined
	readonly resumeStepStartedAt?: (id: string, visit: number) => number | undefined
	readonly http: (
		id: string,
		request: RenderedAutomationHttp,
	) => Effect.Effect<WorkflowActionResult, WorkflowActionFailure, R>
	readonly code: (
		id: string,
		request: WorkflowCodeRequest,
	) => Effect.Effect<WorkflowActionResult, WorkflowActionFailure, R>
	readonly tool: (
		id: string,
		request: WorkflowToolRequest,
	) => Effect.Effect<WorkflowActionResult, WorkflowActionFailure, R>
	readonly child: (
		id: string,
		request: RenderedAutomationChild,
		position: number,
		mode?: "iterate" | { readonly branch: number },
		context?: AutomationChildContext,
	) => WorkflowBranchJoin<R>
	readonly resumedEachChild?: (
		node: string,
		visit: number,
	) =>
		| {
				readonly itemIndex: number
				readonly priorItems: ReadonlyArray<Result.Result<EachItemResult, WorkflowActionFailure>>
				/** Absent when the item it stopped at has not ended. */
				readonly currentResult?: Result.Result<EachItemResult, WorkflowActionFailure>
		  }
		| undefined
	readonly inlineBranch?: (branch: InlineWorkflowBranch) => WorkflowBranchJoin<R>
	readonly parallelFork?: (input: {
		readonly id: string
		readonly node: string
		readonly visit: number
		readonly position: number
		readonly startedAt: number
		readonly branches: ReadonlyArray<{
			readonly name: string
			readonly index: number
			readonly spec: Extract<AutomationNode, { readonly type: "parallel" }>["branches"][string]
			readonly reused?: SettledBranch
			readonly childRequest?: RenderedAutomationChild
			readonly childError?: JudgmentFailure
		}>
	}) => Effect.Effect<
		| ReadonlyArray<{
				readonly name: string
				readonly result: Result.Result<Json, JudgmentFailure>
				readonly branch_id?: string
		  }>
		| WorkflowParked,
		never,
		R
	>
	readonly settledParallelBranches?: (
		node: string,
	) => Readonly<Record<string, SettledBranch>> | undefined
	readonly finishInlineFork?: (
		position: number,
		exits: ReadonlyArray<BranchExit>,
	) => Effect.Effect<void, JudgmentFailure, R>
}

const mapArgument = (value: Json, render: (text: string) => Json): Json => {
	if (typeof value === "string") {
		return render(value)
	}
	if (isList(value)) {
		return value.map((child) => mapArgument(child, render))
	}
	return isRecord(value) ? mapArguments(value, render) : value
}

const mapArguments = (args: Schema.JsonObject, render: (text: string) => Json): Schema.JsonObject =>
	Object.fromEntries(Object.entries(args).map(([key, value]) => [key, mapArgument(value, render)]))

/** The list a node's items reference resolved to, or why it is not one the node can take. */
const listedItems = (
	reference: string,
	items: Json,
	max: number,
): Result.Result<ReadonlyArray<Json>, string> => {
	if (items === null) {
		return Result.fail(
			`${reference} resolved to nothing: run with input that holds it, or point items at a list.`,
		)
	}
	if (!isList(items)) {
		return Result.fail(
			`${reference} resolved to ${isRecord(items) ? "an object" : JSON.stringify(items)}, not a list.`,
		)
	}
	return items.length > max
		? Result.fail(
				`${reference} resolved to a list of ${items.length} items; a node takes at most ${max}.`,
			)
		: Result.succeed(items)
}

const transformItems = (
	node: TransformNode,
	context: AutomationTriggerContext,
	steps: ReadonlyArray<AutomationRunStep>,
	outputLimit: number,
): Result.Result<ReadonlyArray<Json>, WorkflowActionFailure> => {
	const listed = listedItems(
		node.items,
		resolveTemplate(node.items, context, steps),
		MAX_AUTOMATION_EACH_ITEMS,
	)
	if (Result.isFailure(listed)) {
		return Result.fail({
			error_type: "workflow_transform_items_invalid",
			message: listed.failure,
			unrecoverable: false,
		})
	}
	const items = listed.success
	const { operation } = node
	const output: Array<Json> = []
	let bytes = 2
	for (const [index, item] of items.entries()) {
		const delivery = { ...context, index, item }
		if (operation.type === "filter" && !conditionHolds(operation.where, delivery, steps)) {
			continue
		}
		const value =
			operation.type === "map"
				? mapArguments(operation.fields, (text) => resolveTemplate(text, delivery, steps, true))
				: item
		bytes += utf8.encode(JSON.stringify(value)).byteLength + (output.length === 0 ? 0 : 1)
		if (bytes > outputLimit) {
			return Result.fail({
				error_type: "workflow_transform_output_too_large",
				message: `The transformed list exceeds ${outputLimit} bytes.`,
				unrecoverable: false,
			})
		}
		output.push(value)
	}
	return Result.succeed(output)
}

type DecisionRequest = Pick<
	Extract<AutomationNode, { readonly type: "decide" }>,
	"question" | "model" | "provider_credential_id"
>

type Judge<R> = (
	node: string,
	request: DecisionRequest,
	state: string,
	visit: number,
) => Effect.Effect<JudgmentAnswer, JudgmentFailure, R>

const judgeQuestion = <R>(
	judge: Judge<R>,
	id: string,
	request: DecisionRequest,
	input: string,
	visit: number,
) =>
	Effect.gen(function* () {
		if (utf8.encode(input).byteLength > MAX_AUTOMATION_DECISION_INPUT_BYTES) {
			return yield* Effect.fail({
				error_type: "decision_input_too_large",
				message: "The rendered decision input exceeds 64 KiB.",
				unrecoverable: false,
			} satisfies JudgmentFailure)
		}
		const answer = yield* judge(id, request, input, visit)
		if (
			answer.probabilities.length !== answerCount(request.question) ||
			!answer.probabilities.every((p) => Number.isFinite(p) && p >= 0 && p <= 1)
		) {
			return yield* Effect.fail({
				error_type: JUDGMENT_INVALID,
				message: "The decision model returned an answer that does not fit the question.",
				unrecoverable: false,
			} satisfies JudgmentFailure)
		}
		return answer
	})

const guardAnswer = Schema.is(Schema.Literals(["run", "review", "refuse", "unsure"]))

const checkGuard = <R>(
	judge: Judge<R>,
	id: string,
	guard: AutomationGuard,
	input: string,
	visit: number,
) =>
	Effect.gen(function* () {
		const question: AutomationQuestion = {
			type: "choose",
			ask: guard.ask,
			options: {
				run: "The rendered action meets the instructions and can proceed.",
				review: "The rendered action should be reviewed by a person before it proceeds.",
				refuse: "The rendered action violates the instructions and should not proceed.",
			},
			...(guard.sure_at === undefined ? {} : { sure_at: guard.sure_at }),
		}
		const { probabilities, input_tokens } = yield* judgeQuestion(
			judge,
			id,
			{
				question,
				...(guard.provider_credential_id === undefined
					? {}
					: { provider_credential_id: guard.provider_credential_id }),
			},
			input,
			visit,
		)
		const answer = decideExit(question, probabilities)
		return {
			answer: guardAnswer(answer) ? answer : ("unsure" as const),
			probabilities: stepProbabilities(question, probabilities),
			...(input_tokens === undefined ? {} : { input_tokens }),
		}
	})

type WorkflowActionFailure = JudgmentFailure &
	Pick<WorkflowActionResult, "script_calls" | "attempts" | "item_exits">
type EachItemResult = WorkflowActionResult & { readonly resource_exit?: ResourceExit }

const unavailableAction = {
	error_type: "workflow_action_unavailable",
	message: "The workflow action is unavailable.",
	unrecoverable: false,
} satisfies JudgmentFailure

interface RenderedAutomationAction<R> {
	readonly summary: Json
	readonly preview?: Omit<AutomationToolPreview, "node">
	readonly httpRequest?: RenderedAutomationHttp
	readonly toolRequest?: WorkflowToolRequest
	readonly execute: Effect.Effect<WorkflowActionResult, WorkflowActionFailure, R> | undefined
}

export type WorkflowCodePreview<R> = (
	id: string,
	request: WorkflowCodeRequest,
) => Effect.Effect<WorkflowActionResult, WorkflowActionFailure, R> | undefined

const missingConnection = (reference: string) =>
	Effect.fail({
		error_type: "workflow_connection_missing",
		message: `The workflow could not resolve ${reference}.`,
		unrecoverable: false,
	})

/** The host written in a step's address, unless a template could still change it. */
const writtenHost = (template: string): string | undefined => {
	const open = template.indexOf(OPEN)
	const written = open === -1 ? template : template.slice(0, open)
	const host = URL.parse(written)?.host
	return host === "" || (open !== -1 && URL.parse(`${written}1`)?.host !== host) ? undefined : host
}

const renderAction = <R>(
	id: string,
	node: Extract<AutomationNode | ActionNode, { type: "http" | "tool" | "code" }>,
	context: AutomationTriggerContext,
	steps: ReadonlyArray<AutomationRunStep>,
	effects: AutomationEffects<R> | undefined,
	connections: AutomationGraph["connections"],
	previewCode?: WorkflowCodePreview<R>,
): RenderedAutomationAction<R> => {
	if (node.type === "http") {
		const render = (template: string) => renderTemplate(template, context, steps)
		const summary = {
			method: node.method,
			url: render(node.url),
			headers: Object.entries(node.headers ?? {}).map(
				([name, value]) => [name, render(value)] as const,
			),
			...(node.body === undefined ? {} : { body: render(node.body) }),
		}
		const request: RenderedAutomationHttp = {
			...summary,
			...(node.credential === undefined ? {} : { credential: node.credential }),
			...(node.retry === undefined ? {} : { retry: node.retry }),
		}
		const host = writtenHost(node.url)
		return {
			summary,
			httpRequest: request,
			execute: effects?.http(id, request).pipe(
				Effect.mapError((failure) =>
					host === undefined || !failure.error_type.startsWith("http_")
						? failure
						: {
								...failure,
								message: `${failure.message} The request was ${node.method} ${host}.`,
							},
				),
			),
		}
	}
	if (node.type === "tool") {
		const args = mapArguments(node.arguments, (text) => resolveTemplate(text, context, steps))
		const url = resolveWorkflowToolUrl(node.target.url, connections)
		if (url === undefined) {
			return { summary: {}, execute: missingConnection(node.target.url) }
		}
		const target = { ...node.target, url }
		const name = target.type === "mcp" ? target.name : target.operation.name
		const toolRequest: WorkflowToolRequest = {
			target,
			vault_id: node.vault_id,
			credential_id: node.credential_id,
			arguments: args,
			...(node.idempotent === undefined ? {} : { idempotent: node.idempotent }),
			...(node.retry === undefined ? {} : { retry: node.retry }),
		}
		return {
			summary: { url, name, arguments: args },
			toolRequest,
			...(effects === undefined
				? {
						preview: {
							type: "tool" as const,
							name,
							arguments:
								utf8.encode(JSON.stringify(args)).byteLength <= MAX_AUTOMATION_DECISION_INPUT_BYTES
									? args
									: null,
						},
					}
				: {}),
			execute: effects?.tool(id, toolRequest),
		}
	}
	const tools: Record<string, NonNullable<WorkflowCodeRequest["tools"]>[string]> = {}
	for (const [name, tool] of Object.entries(node.tools ?? {})) {
		const url = resolveWorkflowToolUrl(tool.target.url, connections)
		if (url === undefined) {
			return { summary: {}, execute: missingConnection(tool.target.url) }
		}
		tools[name] = { ...tool, target: { ...tool.target, url } }
	}
	const request: WorkflowCodeRequest = {
		script: node.script,
		timeout: node.timeout ?? 5,
		...(node.tools === undefined ? {} : { tools }),
		...(node.max_calls === undefined ? {} : { max_calls: node.max_calls }),
		input: {
			trigger: { ...context },
			nodes: Object.fromEntries(
				steps.map((step) => [
					step.node,
					{
						answer: step.exit,
						probability: step.probability ?? null,
						output: step.output ?? null,
					},
				]),
			),
		},
	}
	return {
		summary: { script: request.script, nodes: request.input["nodes"] ?? {} },
		execute:
			effects?.code(id, request) ??
			(Object.keys(tools).length === 0 ? previewCode?.(id, request) : undefined),
	}
}

const startChildAction = <R>(
	activity: string,
	node: typeof AutomationChildBranch.Type,
	delivery: AutomationTriggerContext,
	steps: ReadonlyArray<AutomationRunStep>,
	effects: AutomationEffects<R> | undefined,
	position: number,
	mode?: "iterate" | { readonly branch: number },
	context?: AutomationChildContext,
) => {
	const input = mapArgument(node.input ?? null, (text) => resolveTemplate(text, delivery, steps))
	const body = JSON.stringify(input)
	return utf8.encode(body).byteLength <= MAX_AUTOMATION_DELIVERY_BODY_LENGTH
		? effects?.child(
				activity,
				{
					automation_id: node.automation_id,
					body,
					timeout: node.timeout ?? DEFAULT_WORKFLOW_WAIT_SECONDS,
				},
				position,
				mode,
				context,
			)
		: Effect.fail({
				error_type: "workflow_child_input_too_large",
				message: "The child automation input is too large.",
				unrecoverable: false,
			} satisfies JudgmentFailure)
}

const childAction = <R>(
	activity: string,
	node: typeof AutomationChildBranch.Type,
	delivery: AutomationTriggerContext,
	steps: ReadonlyArray<AutomationRunStep>,
	effects: AutomationEffects<R> | undefined,
	position: number,
	mode?: "iterate",
	context?: AutomationChildContext,
) =>
	startChildAction(activity, node, delivery, steps, effects, position, mode, context)?.pipe(
		Effect.flatMap(({ join }) => join),
	)

const MAX_NAMED_ITEMS = 10

/** Names the items by number only: what they hold may be private. */
const eachFailureMessage = (failed: ReadonlyArray<number>, count: number, reason: string) => {
	const [first] = failed
	if (failed.length === 1) {
		return `Item ${first} of ${count}: ${reason}`
	}
	const more = failed.length - MAX_NAMED_ITEMS
	const named = failed.slice(0, MAX_NAMED_ITEMS).join(", ")
	return `${failed.length} of ${count} items failed: ${named}${more > 0 ? ` and ${more} more` : ""}. Item ${first}: ${reason}`
}

const runEach = <R>(
	nodeId: string,
	id: string,
	node: EachNode,
	items: ReadonlyArray<Json>,
	context: AutomationTriggerContext,
	steps: ReadonlyArray<AutomationRunStep>,
	effects: AutomationEffects<R>,
	connections: AutomationGraph["connections"],
	position: number,
	visit: number,
	startedAt: number,
): Effect.Effect<WorkflowActionResult | WorkflowParked, WorkflowActionFailure, R> =>
	Effect.gen(function* () {
		let results: ReadonlyArray<Result.Result<EachItemResult, WorkflowActionFailure>>
		const actionDo = node.do
		if (actionDo.type === "run") {
			const resumed = effects.resumedEachChild?.(nodeId, visit)
			const collected: Array<Result.Result<EachItemResult, WorkflowActionFailure>> = []
			for (const [index, item] of items.entries()) {
				if (resumed !== undefined && index < resumed.itemIndex) {
					const prior = resumed.priorItems[index]
					if (prior !== undefined) {
						collected.push(prior)
						continue
					}
				}
				if (resumed?.currentResult !== undefined && index === resumed.itemIndex) {
					collected.push(resumed.currentResult)
					continue
				}
				const activity = `${id}/${index}`
				const delivery = { ...context, item, index }
				const child = childAction(
					activity,
					actionDo,
					delivery,
					steps,
					effects,
					position,
					"iterate",
					{
						node: nodeId,
						visit,
						startedAt,
						itemIndex: index,
						priorItems: collected,
					},
				)
				const childRes = yield* Effect.result(child ?? Effect.fail(unavailableAction))
				if (Result.isSuccess(childRes) && isWorkflowParked(childRes.success)) {
					return childRes.success
				}
				collected.push(
					Result.isFailure(childRes)
						? Result.fail(childRes.failure)
						: Result.succeed<EachItemResult>({ output: childRes.success }),
				)
			}
			results = collected
		} else {
			results = yield* Effect.forEach(
				items,
				(
					item,
					index,
				): Effect.Effect<Result.Result<EachItemResult, WorkflowActionFailure>, never, R> => {
					const activity = `${id}/${index}`
					const delivery = { ...context, item, index }
					if (isWorkflowResource(actionDo)) {
						const request = resourceRequest(actionDo, delivery, steps)
						if (Result.isFailure(request)) {
							return Effect.succeed(Result.fail(request.failure))
						}
						return Effect.result(
							(
								effects.resource?.(nodeId, activity, request.success) ??
								Effect.fail(unavailableAction)
							).pipe(
								Effect.map(({ exit, output }): EachItemResult => ({
									output: { exit, output },
									resource_exit: exit,
								})),
							),
						)
					}
					const action = renderAction(activity, actionDo, delivery, steps, effects, connections)
					return Effect.result(
						action.execute ?? Effect.fail<WorkflowActionFailure>(unavailableAction),
					)
				},
				{
					concurrency: actionDo.type === "sessions" ? 1 : (node.concurrency ?? 1),
				},
			)
		}
		const outputs: Array<Json> = []
		const calls: Array<AutomationScriptCall> = []
		const attempts: Array<AutomationActionAttempt> = []
		const failed: Array<number> = []
		let failure: WorkflowActionFailure | undefined
		for (const [item_index, result] of results.entries()) {
			const scriptCalls = Result.isFailure(result)
				? result.failure.script_calls
				: result.success.script_calls
			calls.push(...(scriptCalls ?? []).map((call) => ({ ...call, item_index })))
			const itemAttempts = Result.isFailure(result)
				? result.failure.attempts
				: result.success.attempts
			attempts.push(...(itemAttempts ?? []).map((attempt) => ({ ...attempt, item_index })))
			if (Result.isFailure(result)) {
				failure ??= result.failure
				failed.push(item_index + 1)
			} else {
				outputs.push(result.success.output)
			}
		}
		const trace = {
			...(calls.length === 0 ? {} : { script_calls: calls }),
			...(attempts.length === 0 ? {} : { attempts }),
			...(isWorkflowResource(node.do) || node.do.type === "run"
				? {
						item_exits: results.map((result) =>
							Result.isFailure(result)
								? ("error" as const)
								: (result.success.resource_exit ?? "out"),
						),
					}
				: {}),
		}
		if (failure !== undefined) {
			return yield* Effect.fail({
				...failure,
				...trace,
				message: eachFailureMessage(failed, results.length, failure.message),
			})
		}
		if (utf8.encode(JSON.stringify(outputs)).byteLength > MAX_AUTOMATION_EACH_OUTPUT_BYTES) {
			return yield* Effect.fail({
				error_type: "workflow_each_output_too_large",
				message: `The combined results exceed ${MAX_AUTOMATION_EACH_OUTPUT_BYTES} bytes.`,
				unrecoverable: false,
				...trace,
			})
		}
		const stored_output = yield* effects.storeOutput?.(id, outputs) ?? Effect.undefined
		return {
			output: outputs,
			...trace,
			...(stored_output === undefined ? {} : { stored_output }),
		} satisfies WorkflowActionResult
	})

const runParallelBranches = <R>(
	nodeId: string,
	id: string,
	node: Extract<AutomationNode, { readonly type: "parallel" }>,
	context: AutomationTriggerContext,
	steps: ReadonlyArray<AutomationRunStep>,
	effects: AutomationEffects<R>,
	position: number,
	visit: number,
	startedAt: number,
) =>
	Effect.gen(function* () {
		// Admit branches in declaration order before waiting for any of them.
		const declared = Object.entries(node.branches)
		const settled = effects.settledParallelBranches?.(id) ?? {}
		let branches: ReadonlyArray<{
			readonly name: string
			readonly result: Result.Result<Json, JudgmentFailure>
			readonly branch_id?: string
		}>
		if (effects.parallelFork !== undefined) {
			const prepared = declared.map(([name, spec], index) => {
				const reused = Object.hasOwn(settled, name) ? settled[name] : undefined
				if (reused !== undefined || "start" in spec) {
					return { name, index: index + 1, spec, ...(reused === undefined ? {} : { reused }) }
				}
				const input = mapArgument(spec.input ?? null, (text) =>
					resolveTemplate(text, context, steps),
				)
				const body = JSON.stringify(input)
				if (utf8.encode(body).byteLength > MAX_AUTOMATION_DELIVERY_BODY_LENGTH) {
					return {
						name,
						index: index + 1,
						spec,
						childError: {
							error_type: "workflow_child_input_too_large",
							message: "The child automation input is too large.",
							unrecoverable: false,
						} satisfies JudgmentFailure,
					}
				}
				return {
					name,
					index: index + 1,
					spec,
					childRequest: {
						automation_id: spec.automation_id,
						body,
						timeout: spec.timeout ?? DEFAULT_WORKFLOW_WAIT_SECONDS,
					},
				}
			})
			const forked = yield* effects.parallelFork({
				id,
				node: nodeId,
				visit,
				position,
				startedAt,
				branches: prepared,
			})
			if (isWorkflowParked(forked)) {
				return forked
			}
			branches = forked
		} else {
			const started = yield* Effect.forEach(declared, ([name, branch], index) => {
				const reused = Object.hasOwn(settled, name) ? settled[name] : undefined
				const start: WorkflowBranchJoin<R> =
					reused !== undefined
						? Effect.succeed({
								join: Effect.succeed(reused.output),
								...(reused.branch_id === undefined ? {} : { branch_id: reused.branch_id }),
							})
						: "start" in branch
							? (effects.inlineBranch?.({
									activity: id,
									name,
									start: branch.start,
									position,
									branch: index + 1,
									expected: declared.length,
								}) ?? Effect.fail(unavailableAction))
							: (startChildAction(id, branch, context, steps, effects, position, {
									branch: index + 1,
								}) ?? Effect.fail(unavailableAction))
				return Effect.result(start).pipe(Effect.map((result) => ({ name, result })))
			})
			const joinedBranches = yield* Effect.forEach(
				started,
				({ name, result }) => {
					const branchId = Result.isSuccess(result) ? result.success.branch_id : undefined
					const join = Result.isFailure(result) ? Effect.fail(result.failure) : result.success.join
					return Effect.result(join).pipe(
						Effect.map((joined) => ({
							name,
							result: joined,
							...(branchId === undefined ? {} : { branch_id: branchId }),
						})),
					)
				},
				{ concurrency: "unbounded" },
			)
			const settledBranches: Array<{
				readonly name: string
				readonly result: Result.Result<Json, JudgmentFailure>
				readonly branch_id?: string
			}> = []
			for (const entry of joinedBranches) {
				if (Result.isSuccess(entry.result) && isWorkflowParked(entry.result.success)) {
					return entry.result.success
				}
				settledBranches.push({
					name: entry.name,
					result: Result.isFailure(entry.result)
						? Result.fail(entry.result.failure)
						: Result.succeed(entry.result.success),
					...(entry.branch_id === undefined ? {} : { branch_id: entry.branch_id }),
				})
			}
			branches = settledBranches
		}
		const branch_exits = Object.fromEntries(
			branches.map(({ name, result }) => [
				name,
				Result.isFailure(result) ? ("error" as const) : ("out" as const),
			]),
		)
		const branchRuns = branches.flatMap(({ name, branch_id }) =>
			branch_id !== undefined ? [[name, branch_id] as const] : [],
		)
		const trace = {
			branch_exits,
			...(branchRuns.length === 0 ? {} : { branch_runs: Object.fromEntries(branchRuns) }),
			...(Object.keys(settled).length === 0 ? {} : { reused_branches: Object.keys(settled) }),
		}
		const hasInlineBranch = declared.some(([, branch]) => "start" in branch)
		if (hasInlineBranch && effects.finishInlineFork !== undefined) {
			const exits = branches.map(({ result }): BranchExit =>
				Result.isFailure(result) ? "error" : "out",
			)
			yield* effects
				.finishInlineFork(position, exits)
				.pipe(Effect.mapError((failure) => ({ ...failure, ...trace })))
		}
		const outputs: ReadonlyArray<readonly [string, Json]> = branches.flatMap(({ name, result }) =>
			Result.isFailure(result) ? [] : [[name, result.success]],
		)
		const failed = branches.find(({ result }) => Result.isFailure(result))?.result
		const failure =
			failed !== undefined && Result.isFailure(failed) ? { ...failed.failure, ...trace } : undefined
		if (failure !== undefined && (!hasInlineBranch || outputs.length === 0)) {
			return yield* Effect.fail(failure)
		}
		const output = Object.fromEntries(outputs)
		const bytes = utf8.encode(JSON.stringify(output)).byteLength
		if (bytes > MAX_AUTOMATION_EACH_OUTPUT_BYTES) {
			return yield* Effect.fail(
				failure ?? {
					error_type: "workflow_parallel_output_too_large",
					message: `The combined branch results exceed ${MAX_AUTOMATION_EACH_OUTPUT_BYTES} bytes.`,
					unrecoverable: false,
					...trace,
				},
			)
		}
		const storage = yield* Effect.result(effects.storeOutput?.(id, output) ?? Effect.undefined)
		if (Result.isFailure(storage)) {
			return yield* Effect.fail(failure ?? { ...storage.failure, ...trace })
		}
		if (
			failure !== undefined &&
			storage.success === undefined &&
			bytes > MAX_AUTOMATION_INLINE_OUTPUT_BYTES
		) {
			return yield* Effect.fail(failure)
		}
		const completed = {
			output,
			...(storage.success === undefined ? {} : { stored_output: storage.success }),
		}
		if (failure !== undefined) {
			return yield* Effect.fail({ ...failure, completed })
		}
		return { ...completed, ...trace }
	})

const guardAction = <R>(
	id: string,
	config: AutomationGuard | undefined,
	context: AutomationTriggerContext,
	request: Json,
	judge: Judge<R>,
	effects: AutomationEffects<R> | undefined,
	visit: number,
	startedAt: number,
): Effect.Effect<
	{
		readonly verdict: "run" | "refused" | "cancelled" | "parked"
		readonly guard?: AutomationRunStep["guard"]
	},
	JudgmentFailure,
	R
> =>
	Effect.gen(function* () {
		if (config === undefined) {
			return { verdict: "run" as const }
		}
		const resumed = effects?.resumeGuard?.(id, visit)
		if (resumed !== undefined) {
			const approval =
				resumed.resolution === "elapsed" || resumed.resolution === "received"
					? "timed_out"
					: resumed.resolution
			return {
				verdict:
					approval === "approved"
						? ("run" as const)
						: approval === "cancelled"
							? ("cancelled" as const)
							: ("refused" as const),
				guard: { ...resumed.guard, approval },
			}
		}
		const guard = yield* checkGuard(
			judge,
			id,
			config,
			JSON.stringify({ trigger: context, request }),
			visit,
		)
		if (guard.answer === "refuse") {
			return { verdict: "refused" as const, guard }
		}
		if (guard.answer === "run" || effects?.wait === undefined) {
			return { verdict: "run" as const, guard }
		}
		const resolution = yield* effects.wait(
			id,
			{
				kind: "approval",
				seconds: DEFAULT_WORKFLOW_WAIT_SECONDS,
				message: `Approve the action in step ${id}?`,
			},
			visit,
			{ startedAt, guard },
		)
		if (isWorkflowParked(resolution)) {
			return { verdict: "parked" as const }
		}
		const approval =
			resolution === "elapsed" || resolution === "received" ? "timed_out" : resolution
		return {
			verdict:
				approval === "approved"
					? ("run" as const)
					: approval === "cancelled"
						? ("cancelled" as const)
						: ("refused" as const),
			guard: { ...guard, approval },
		}
	})

export const walkGraph = <R>(
	graph: AutomationGraph,
	readContext: () => AutomationTriggerContext,
	judge: Judge<R>,
	liveEffects?: AutomationEffects<R>,
	waitForTerminalAgent = false,
	previewCode?: WorkflowCodePreview<R>,
	inherited?: {
		readonly node?: string
		readonly item?: number
		readonly inputs: ReadonlyArray<AutomationRunStep>
		readonly checkHttp?: (
			request: RenderedAutomationHttp,
		) => Effect.Effect<AutomationHttpPreview, JudgmentFailure>
		readonly checkTool?: (
			request: WorkflowToolRequest,
		) => Effect.Effect<AutomationHttpPreview | undefined, JudgmentFailure>
		readonly checkResource?: (
			request: AutomationResourceNode,
		) => Effect.Effect<void, JudgmentFailure>
	},
): Effect.Effect<GraphOutcome, never, R> =>
	Effect.gen(function* () {
		const previewNode = inherited?.node
		const checkHttp = previewNode === undefined ? undefined : inherited?.checkHttp
		const checkTool = previewNode === undefined ? undefined : inherited?.checkTool
		const checkAction = (
			node: AutomationNode | ActionNode,
			{
				httpRequest,
				toolRequest,
			}: Pick<RenderedAutomationAction<R>, "httpRequest" | "toolRequest">,
		) => {
			if (previewNode === undefined) {
				return undefined
			}
			if (checkHttp !== undefined && httpRequest !== undefined) {
				return { type: "http" as const, effect: checkHttp(httpRequest) }
			}
			if (checkTool !== undefined && toolRequest?.target.type === "openapi") {
				return { type: "tool" as const, effect: checkTool(toolRequest) }
			}
			if (
				node.type !== "tool" ||
				node.argument_fields === undefined ||
				toolRequest?.target.type !== "mcp"
			) {
				return undefined
			}
			const args = toolRequest.arguments
			const mismatch = Object.entries(node.argument_fields).find(([field, types]) => {
				const value = Object.hasOwn(args, field) ? args[field] : undefined
				return value !== undefined && !matchesAutomationArgumentTypes(value, types)
			})
			if (mismatch === undefined) {
				return undefined
			}
			const [field, types] = mismatch
			return {
				type: "tool" as const,
				effect: Effect.fail({
					error_type: "tool_arguments_invalid",
					message: `The saved MCP field ${JSON.stringify(field)} expects ${types.join(" or ")}.`,
					unrecoverable: false,
				} satisfies JudgmentFailure),
			}
		}
		const checkResourceRequest = (request: ReturnType<typeof resourceRequest>) =>
			Result.isFailure(request)
				? Effect.fail(request.failure)
				: (inherited?.checkResource?.(request.success) ?? Effect.void)
		const effects = previewNode === undefined ? liveEffects : undefined
		const sharedStepBudget =
			inherited !== undefined ||
			Object.values(graph.nodes).some((node) => inlineBranchesOf(node).length > 0)
		const reserveSteps = (activity: string, count: number) =>
			!sharedStepBudget || count === 0
				? Effect.succeed(true)
				: (effects?.reserveSteps?.(activity, count) ?? Effect.succeed(true))
		const stepLimit = {
			error_type: "workflow_step_limit",
			message: `The workflow can run at most ${MAX_AUTOMATION_RUN_STEPS} steps.`,
			unrecoverable: false,
		}
		let loadedContext: AutomationTriggerContext | undefined
		const context = () => (loadedContext ??= readContext())
		const steps: Array<AutomationRunStep> = []
		const priorSteps = effects?.priorSteps ?? []
		const positionOffset = effects?.stepPositionOffset ?? 0
		const inputs: Array<AutomationRunStep> = [...(inherited?.inputs ?? []), ...priorSteps]
		let at: string | null = previewNode ?? graph.start
		let spent = priorSteps.length
		let startedAt = 0
		let visit = 1
		const visits = new Map<string, number>()
		const repeats = new Map<string, number>()
		for (const step of priorSteps) {
			visits.set(step.node, Math.max(visits.get(step.node) ?? 0, step.visit ?? 1))
			if (step.repeat !== undefined) {
				repeats.set(step.node, Math.max(repeats.get(step.node) ?? 0, step.repeat.attempt))
			}
		}
		const targetOf = (step: AutomationRunStep): string | null | undefined => {
			const node = graph.nodes[step.node]
			if (step.exit === null) {
				return node?.type === "end" || node?.type === "agent" ? null : undefined
			}
			if (node === undefined || !("then" in node)) {
				return null
			}
			const exits: Readonly<Partial<Record<string, string | null>>> = node.then ?? {}
			return exits[step.exit] ?? null
		}
		const append = (step: AutomationRunStep, hydrated?: Json, next = targetOf(step)) =>
			Effect.gen(function* () {
				const calls =
					effects?.recordToolCalls === true
						? (step.tool_calls ?? 0) + (step.script_calls?.length ?? 0)
						: 0
				const traced = {
					...step,
					...(visit === 1 ? {} : { visit }),
					...(calls === 0 ? {} : { tool_calls: calls }),
				}
				const recorded =
					effects === undefined
						? traced
						: yield* effects.finishStep(positionOffset + steps.length + 1, startedAt, traced, next)
				steps.push(recorded)
				const { stored_output: _reference, ...input } = recorded
				inputs.push(hydrated === undefined ? input : { ...input, output: hydrated })
			})
		const appendOutput = (
			step: AutomationRunStep,
			{ output, stored_output, state_writes: _writes, ...trace }: WorkflowActionResult,
		) =>
			stored_output === undefined
				? append({ ...step, ...trace, output })
				: append({ ...step, ...trace, stored_output }, output)
		/** What a run comes to with the step that leads nowhere, its output restored. */
		const outcomeAfter = (step: AutomationRunStep): GraphOutcome => {
			const node = graph.nodes[step.node]
			if (node?.type === "end") {
				const result =
					node.result === undefined ? undefined : renderTemplate(node.result, context(), inputs)
				if (result !== undefined && !fitsResult(result)) {
					return {
						kind: "failed",
						steps,
						error_type: "workflow_result_too_large",
						message: "The workflow result is too long.",
						unrecoverable: false,
					}
				}
				return { kind: "completed", steps, ...(result === undefined ? {} : { result }) }
			}
			if (node?.type === "agent") {
				if (step.exit === null) {
					return { kind: "agent", steps }
				}
				if (step.exit === "done") {
					const text =
						step.output !== undefined && isRecord(step.output) ? step.output["text"] : undefined
					return {
						kind: "completed",
						steps,
						...(waitForTerminalAgent && typeof text === "string" ? { result: text } : {}),
					}
				}
				if (step.exit !== "error" && node.then !== undefined) {
					return { kind: "ended", steps }
				}
				return {
					kind: "failed",
					steps,
					error_type: step.error?.type ?? "workflow_agent_error",
					message:
						step.error?.message ??
						(step.exit === "error"
							? "The agent did not finish the turn."
							: "The child automation's agent did not complete its work."),
					unrecoverable: false,
				}
			}
			if (node?.type === "batch" && step.exit === "out") {
				return { kind: "completed", steps }
			}
			if (node?.type === "decide" && (step.error === undefined || node.then[ERROR_EXIT] === null)) {
				return { kind: "ended", steps }
			}
			if (step.exit === "cancelled") {
				return { kind: "cancelled", steps }
			}
			if (step.error !== undefined) {
				return {
					kind: "failed",
					steps,
					error_type: step.error.type,
					message: step.error.message,
					unrecoverable: false,
				}
			}
			return { kind: "ended", steps }
		}
		const failPreview = (
			id: string,
			type: AutomationRunStep["type"],
			failure: JudgmentFailure,
			preview?: Omit<AutomationToolPreview, "node">,
		) =>
			Effect.gen(function* () {
				yield* append({
					node: id,
					type,
					exit: "error",
					error: { type: failure.error_type, message: failure.message },
				})
				return {
					kind: "failed",
					steps,
					...failure,
					...(preview === undefined ? {} : { action: { node: id, ...preview } }),
				} satisfies GraphOutcome
			})
		// A script is given every output, so it reads them all.
		const erasedInput = (node: AutomationNode | undefined) =>
			effects === undefined || node === undefined
				? undefined
				: node.type === "code"
					? erasedOutput(inputs, () => true)
					: erasedOutputRead(templatesOf(node), inputs)
		const last = priorSteps.at(-1)
		if (effects?.ended === true && last !== undefined) {
			const node = graph.nodes[last.node]
			const erased =
				node?.type === "end" || (node?.type === "agent" && last.exit === null)
					? erasedInput(node)
					: node?.type === "agent" && waitForTerminalAgent
						? erasedOutput([last], () => true)
						: undefined
			return erased === undefined ? outcomeAfter(last) : { kind: "failed", steps, ...erased }
		}
		while (
			at !== null &&
			spent < MAX_AUTOMATION_RUN_STEPS &&
			(previewNode === undefined || steps.length === 0)
		) {
			spent += 1
			const id: string = at
			visit = (visits.get(id) ?? 0) + 1
			visits.set(id, visit)
			const activity = nodeVisitKey(id, visit)
			const node: AutomationNode | undefined = Object.hasOwn(graph.nodes, id)
				? graph.nodes[id]
				: undefined
			if (node === undefined) {
				break
			}
			if (effects !== undefined) {
				const started = yield* effects.startStep(positionOffset + steps.length + 1)
				if (started.stop === "cancelled") {
					return { kind: "cancelled", steps } satisfies GraphOutcome
				}
				if (started.stop === "timed_out") {
					const resumedAt = effects.resumeStepStartedAt?.(id, visit)
					if (resumedAt !== undefined) {
						startedAt = resumedAt
						// A drive cut here comes back to this step, out of time again, not to its error exit.
						yield* append(
							{
								node: id,
								type: node.type,
								exit: "error",
								error: { type: WORKFLOW_DEADLINE.error_type, message: WORKFLOW_DEADLINE.message },
							},
							undefined,
							id,
						)
					}
					return { kind: "failed", steps, ...WORKFLOW_DEADLINE } satisfies GraphOutcome
				}
				if (started.stop === "budget_exceeded") {
					return { kind: "failed", steps, ...WORKFLOW_BUDGET_EXCEEDED } satisfies GraphOutcome
				}
				const erased = erasedInput(node)
				if (erased !== undefined) {
					return { kind: "failed", steps, ...erased } satisfies GraphOutcome
				}
				if (!(yield* reserveSteps(activity, 1))) {
					return { kind: "failed", steps, ...stepLimit } satisfies GraphOutcome
				}
				startedAt = effects.resumeStepStartedAt?.(id, visit) ?? started.at
			}
			if (node.type === "model") {
				if (effects?.model === undefined) {
					yield* append({ node: id, type: "model", exit: null })
					return { kind: "waiting", steps } satisfies GraphOutcome
				}
				const result = yield* Effect.result(
					effects.model(activity, {
						model: node.model,
						provider_credential_id: node.provider_credential_id,
						prompt: renderTemplate(node.prompt, context(), inputs),
						...(node.output_schema === undefined ? {} : { output_schema: node.output_schema }),
					}),
				)
				if (Result.isSuccess(result)) {
					const { input_tokens, output_tokens, ...output } = result.success
					yield* appendOutput(
						{
							node: id,
							type: "model",
							exit: "out",
							...(input_tokens === undefined ? {} : { input_tokens }),
							...(output_tokens === undefined ? {} : { output_tokens }),
						},
						output,
					)
					at = node.then.out
				} else {
					const failure = result.failure
					yield* append({
						node: id,
						type: "model",
						exit: "error",
						error: { type: failure.error_type, message: failure.message },
					})
					if (node.then.error === null) {
						return { kind: "failed", steps, ...failure } satisfies GraphOutcome
					}
					at = node.then.error
				}
				continue
			}
			if (node.type === "consolidate") {
				if (effects?.consolidate === undefined) {
					yield* append({ node: id, type: "consolidate", exit: null })
					return { kind: "waiting", steps } satisfies GraphOutcome
				}
				const result = yield* Effect.result(effects.consolidate(activity, node))
				if (Result.isSuccess(result)) {
					const { input_tokens, output_tokens, exit, ...output } = result.success
					yield* appendOutput(
						{
							node: id,
							type: "consolidate",
							exit,
							...(input_tokens === undefined ? {} : { input_tokens }),
							...(output_tokens === undefined ? {} : { output_tokens }),
						},
						output,
					)
					at = node.then[exit]
				} else {
					const failure = result.failure
					yield* append({
						node: id,
						type: "consolidate",
						exit: "error",
						error: { type: failure.error_type, message: failure.message },
					})
					if (node.then.error === null) {
						return { kind: "failed", steps, ...failure } satisfies GraphOutcome
					}
					at = node.then.error
				}
				continue
			}
			if (node.type === "batch") {
				if (effects?.batch === undefined) {
					yield* append({ node: id, type: "batch", exit: null })
					return { kind: "waiting", steps } satisfies GraphOutcome
				}
				const listed = listedItems(
					node.items,
					resolveTemplate(node.items, context(), inputs),
					node.max_items ?? MAX_AUTOMATION_BATCH_ITEMS,
				)
				const items = Result.getOrElse(listed, (): ReadonlyArray<Json> => [])
				const result = Result.isFailure(listed)
					? ({
							exit: "error",
							error: { type: "workflow_batch_items_invalid", message: listed.failure },
						} satisfies AutomationBatchResult)
					: yield* effects.batch(
							id,
							node,
							items,
							(index) =>
								renderTemplate(
									node.prompt,
									{ ...context(), item: items[index] ?? null, index },
									inputs,
								),
							inputs,
							visit,
						)
				if (isWorkflowParked(result)) {
					return { kind: "waiting", steps } satisfies GraphOutcome
				}
				if (result.exit === "out") {
					const step: AutomationRunStep = {
						node: id,
						type: "batch",
						exit: "out",
						output: result.output,
					}
					yield* append(step)
					at = node.then.out
					if (at === null) {
						return outcomeAfter(step)
					}
					continue
				}
				yield* append({ node: id, type: "batch", exit: "error", error: result.error })
				if (node.then.error === null) {
					return {
						kind: "failed",
						steps,
						error_type: result.error.type,
						message: result.error.message,
						unrecoverable: false,
					} satisfies GraphOutcome
				}
				at = node.then.error
				continue
			}
			if (node.type === "agent") {
				const exits:
					| Readonly<Partial<Record<AutomationAgentResult["exit"], string | null>>>
					| undefined = node.then
				if (effects === undefined || (exits === undefined && !waitForTerminalAgent)) {
					yield* append({ node: id, type: "agent", exit: null })
					return { kind: "agent", steps } satisfies GraphOutcome
				}
				const source = node.criteria?.source
				const render = (text: string) => renderTemplate(text, context(), inputs)
				const resolved =
					source === undefined || node.criteria === undefined
						? node
						: {
								...node,
								criteria: {
									...node.criteria,
									source: {
										...source,
										artifact_id: render(source.artifact_id),
										path: render(source.path),
										revision_prompt: render(source.revision_prompt),
									},
								},
							}
				const reply = yield* effects.agent(id, resolved, inputs, visit)
				if (isWorkflowParked(reply)) {
					return { kind: "waiting", steps } satisfies GraphOutcome
				}
				const content =
					reply.output === undefined
						? undefined
						: {
								text:
									effects.storeOutput === undefined
										? reply.output.slice(0, MAX_WORKFLOW_AGENT_OUTPUT_LENGTH)
										: reply.output,
							}
				const stored =
					content === undefined || effects.storeOutput === undefined
						? Result.succeed(undefined)
						: yield* Effect.result(effects.storeOutput(activity, content))
				const agent: AutomationAgentResult = Result.isFailure(stored)
					? {
							...reply,
							exit: "error",
							error: { type: stored.failure.error_type, message: stored.failure.message },
						}
					: reply
				const output = Result.isFailure(stored) ? undefined : content
				const reference = Result.isSuccess(stored) ? stored.success : undefined
				const step: AutomationRunStep = {
					node: id,
					type: "agent",
					exit: agent.exit,
					...(agent.session_id === undefined ? {} : { session_id: agent.session_id }),
					...(agent.agent === undefined ? {} : { agent: agent.agent }),
					...(reference !== undefined
						? { stored_output: reference }
						: output === undefined
							? {}
							: { output }),
					...(agent.error === undefined ? {} : { error: agent.error }),
					...(agent.criteria === undefined ? {} : { criteria: agent.criteria }),
				}
				yield* append(step, reference === undefined ? undefined : output)
				at = exits?.[agent.exit] ?? null
				if (at === null) {
					return outcomeAfter({ ...step, ...(output === undefined ? {} : { output }) })
				}
				continue
			}
			if (node.type === "end") {
				const step: AutomationRunStep = { node: id, type: "end", exit: null }
				yield* append(step)
				return outcomeAfter(step)
			}
			if (node.type === "wait" || node.type === "approve") {
				if (effects === undefined) {
					yield* append({ node: id, type: node.type, exit: null })
					return { kind: "waiting", steps } satisfies GraphOutcome
				}
				const request: RenderedAutomationWait =
					node.type === "wait"
						? "for" in node
							? { kind: "delay" as const, seconds: node.for, message: null }
							: { kind: "signal" as const, seconds: node.until.timeout, message: node.until.signal }
						: {
								kind: "approval" as const,
								seconds: node.timeout ?? DEFAULT_WORKFLOW_WAIT_SECONDS,
								message: renderTemplate(node.message, context(), inputs),
							}
				if (request.message !== null && !fitsResult(request.message)) {
					return {
						kind: "failed",
						steps,
						error_type: "approval_message_too_large",
						message: "The rendered approval message is too long.",
						unrecoverable: false,
					} satisfies GraphOutcome
				}
				const result = yield* effects.wait(id, request, visit, { startedAt })
				if (isWorkflowParked(result)) {
					return { kind: "waiting", steps } satisfies GraphOutcome
				}
				if (result === "cancelled") {
					yield* append({ node: id, type: node.type, exit: result })
					return { kind: "cancelled", steps } satisfies GraphOutcome
				}
				if (node.type === "wait") {
					const exit = "until" in node && result !== "received" ? "timed_out" : "out"
					at = exit === "timed_out" && "until" in node ? node.then.timed_out : node.then.out
					yield* append({ node: id, type: "wait", exit })
				} else {
					const exit = result === "elapsed" || result === "received" ? "timed_out" : result
					at = node.then[exit]
					yield* append({ node: id, type: "approve", exit })
				}
				continue
			}
			if (isWorkflowResource(node)) {
				const resource = effects?.resource
				if (resource === undefined) {
					if (previewNode !== undefined) {
						const checked = yield* Effect.result(
							checkResourceRequest(resourceRequest(node, context(), inputs)),
						)
						if (Result.isFailure(checked)) {
							return yield* failPreview(id, node.type, checked.failure)
						}
					}
					yield* append({ node: id, type: node.type, exit: null })
					return { kind: "waiting", steps } satisfies GraphOutcome
				}
				const rendered = resourceRequest(node, context(), inputs)
				const result = Result.isFailure(rendered)
					? Result.fail(rendered.failure)
					: yield* Effect.result(resource(id, activity, rendered.success))
				if (Result.isFailure(result)) {
					const failure = result.failure
					yield* append({
						node: id,
						type: node.type,
						exit: "error",
						error: { type: failure.error_type, message: failure.message },
					})
					if (node.then.error === null) {
						return { kind: "failed", steps, ...failure } satisfies GraphOutcome
					}
					at = node.then.error
				} else {
					const { exit, ...output } = result.success
					yield* appendOutput({ node: id, type: node.type, exit }, output)
					const exits: Readonly<Partial<Record<ResourceExit, string | null>>> = node.then
					at = exits[exit] ?? null
				}
				continue
			}

			if (node.type === "transform") {
				const store = effects?.storeOutput
				const transformed = transformItems(
					node,
					context(),
					inputs,
					MAX_AUTOMATION_STORED_OUTPUT_BYTES,
				)
				const result = yield* Effect.fromResult(transformed).pipe(
					Effect.flatMap((output) =>
						Effect.map(
							store?.(activity, output) ?? Effect.undefined,
							(stored_output): WorkflowActionResult => ({
								output,
								...(stored_output === undefined ? {} : { stored_output }),
							}),
						),
					),
					Effect.result,
				)
				if (Result.isSuccess(result)) {
					yield* appendOutput({ node: id, type: "transform", exit: "out" }, result.success)
					at = node.then.out
				} else {
					const failure = result.failure
					yield* append({
						node: id,
						type: "transform",
						exit: "error",
						error: { type: failure.error_type, message: failure.message },
					})
					if (node.then.error === null) {
						return { kind: "failed", steps, ...failure } satisfies GraphOutcome
					}
					at = node.then.error
				}
				continue
			}
			if (node.type === "each") {
				let toolCalls = 0
				const listed = listedItems(
					node.items,
					resolveTemplate(node.items, context(), inputs),
					node.max_items ?? MAX_AUTOMATION_EACH_ITEMS,
				)
				const items = Result.getOrElse(listed, (): ReadonlyArray<Json> => [])
				let failure: WorkflowActionFailure | undefined
				if (Result.isFailure(listed)) {
					failure = {
						error_type: "workflow_each_items_invalid",
						message: listed.failure,
						unrecoverable: false,
					}
				} else if (
					spent + items.length > MAX_AUTOMATION_RUN_STEPS ||
					!(yield* reserveSteps(`${activity}/items`, items.length))
				) {
					failure = stepLimit
				} else if (
					previewNode !== undefined &&
					inherited?.item !== undefined &&
					inherited.item > items.length
				) {
					return yield* failPreview(id, "each", {
						error_type: "workflow_preview_item_unavailable",
						message: "Choose an item that exists in the sample list.",
						unrecoverable: false,
					})
				} else if (effects === undefined && items.length > 0) {
					const action = node.do
					const itemNumber = inherited?.item ?? 1
					let httpRequest: AutomationHttpPreview | undefined
					if (
						previewNode !== undefined &&
						(isWorkflowResource(action) ||
							(checkHttp !== undefined && action.type === "http") ||
							(action.type === "tool" &&
								(action.target.type === "mcp"
									? action.argument_fields !== undefined
									: checkTool !== undefined)))
					) {
						const checked = yield* Effect.result(
							Effect.forEach(items, (item, index) => {
								const delivery = { ...context(), item, index }
								const validation: Effect.Effect<AutomationHttpPreview | void, JudgmentFailure> =
									isWorkflowResource(action)
										? checkResourceRequest(resourceRequest(action, delivery, inputs))
										: (checkAction(
												action,
												renderAction(
													`${activity}/${index}`,
													action,
													delivery,
													inputs,
													undefined,
													graph.connections,
												),
											)?.effect ?? Effect.void)
								return validation.pipe(
									Effect.mapBoth({
										onSuccess: (request) =>
											request === undefined || index + 1 !== itemNumber
												? undefined
												: { ...request, item: { number: itemNumber, count: items.length } },
										onFailure: (failure) => ({
											...failure,
											message: `Item ${index + 1}: ${failure.message}`,
										}),
									}),
								)
							}),
						)
						if (Result.isFailure(checked)) {
							return yield* failPreview(id, "each", checked.failure)
						}
						httpRequest = checked.success[itemNumber - 1]
					}
					const index = itemNumber - 1
					const item = items[index]
					const toolPreview =
						previewNode !== undefined && action.type === "tool" && item !== undefined
							? renderAction(
									`${activity}/${index}`,
									action,
									{ ...context(), item, index },
									inputs,
									undefined,
									graph.connections,
								).preview
							: undefined
					yield* append({ node: id, type: "each", exit: null })
					return {
						kind: "waiting",
						steps,
						...(httpRequest === undefined ? {} : { http_request: httpRequest }),
						...(toolPreview === undefined
							? {}
							: {
									action: {
										...toolPreview,
										node: id,
										item: { number: itemNumber, count: items.length },
									},
								}),
					} satisfies GraphOutcome
				} else {
					spent += items.length
					toolCalls =
						node.do.type === "tool" && effects?.recordToolCalls === true ? items.length : 0
					const output = yield* Effect.result(
						effects === undefined
							? Effect.succeed<WorkflowActionResult | WorkflowParked>({ output: [] })
							: runEach(
									id,
									activity,
									node,
									items,
									context(),
									inputs,
									effects,
									graph.connections,
									positionOffset + steps.length + 1,
									visit,
									startedAt,
								),
					)
					if (Result.isSuccess(output)) {
						if (isWorkflowParked(output.success)) {
							return { kind: "waiting", steps } satisfies GraphOutcome
						}
						yield* appendOutput(
							{
								node: id,
								type: "each",
								exit: "out",
								...(toolCalls === 0 ? {} : { tool_calls: toolCalls }),
								...(output.success.item_exits === undefined
									? {}
									: { item_exits: output.success.item_exits }),
							},
							output.success,
						)
						at = node.then.out
						continue
					}
					failure = output.failure
				}
				yield* append({
					node: id,
					type: "each",
					exit: "error",
					...(toolCalls === 0 ? {} : { tool_calls: toolCalls }),
					...(failure.script_calls === undefined ? {} : { script_calls: failure.script_calls }),
					...(failure.attempts === undefined ? {} : { attempts: failure.attempts }),
					...(failure.item_exits === undefined ? {} : { item_exits: failure.item_exits }),
					error: { type: failure.error_type, message: failure.message },
				})
				if (node.then.error === null) {
					return { kind: "failed", steps, ...failure } satisfies GraphOutcome
				}
				at = node.then.error
				continue
			}
			if (node.type === "parallel") {
				if (effects === undefined) {
					yield* append({ node: id, type: "parallel", exit: null })
					return { kind: "waiting", steps } satisfies GraphOutcome
				}
				const branchCount = Object.keys(node.branches).length
				const enoughSteps =
					spent + branchCount <= MAX_AUTOMATION_RUN_STEPS &&
					(yield* reserveSteps(`${activity}/branches`, branchCount))
				if (enoughSteps) {
					spent += branchCount
				}
				const result = yield* Effect.result(
					!enoughSteps
						? Effect.fail<ParallelFailure>({ ...stepLimit, branch_exits: {} })
						: runParallelBranches(
								id,
								activity,
								node,
								context(),
								inputs,
								effects,
								positionOffset + steps.length + 1,
								visit,
								startedAt,
							),
				)
				if (Result.isSuccess(result)) {
					if (isWorkflowParked(result.success)) {
						return { kind: "waiting", steps } satisfies GraphOutcome
					}
					yield* appendOutput(
						{ node: id, type: "parallel", exit: "out", branch_exits: result.success.branch_exits },
						result.success,
					)
					at = node.then.out
				} else {
					const { branch_exits, branch_runs, reused_branches, completed, ...failure } =
						result.failure
					const step: AutomationRunStep = {
						node: id,
						type: "parallel",
						exit: "error",
						branch_exits,
						...(branch_runs === undefined ? {} : { branch_runs }),
						...(reused_branches === undefined ? {} : { reused_branches }),
						error: { type: failure.error_type, message: failure.message },
					}
					yield* completed === undefined ? append(step) : appendOutput(step, completed)
					if (node.then.error === null) {
						return { kind: "failed", steps, ...failure } satisfies GraphOutcome
					}
					at = node.then.error
				}
				continue
			}
			if (node.type === "run") {
				const child = startChildAction(
					activity,
					node,
					context(),
					inputs,
					effects,
					positionOffset + steps.length + 1,
					undefined,
					{ node: id, visit, startedAt },
				)
				if (child === undefined) {
					yield* append({ node: id, type: "run", exit: null })
					return { kind: "waiting", steps } satisfies GraphOutcome
				}
				const started = yield* Effect.result(child)
				const result = yield* Effect.result(
					Result.isFailure(started) ? Effect.fail(started.failure) : started.success.join,
				)
				const childRun =
					Result.isFailure(started) || started.success.child_run_id === undefined
						? {}
						: { child_run_id: started.success.child_run_id }
				if (Result.isSuccess(result)) {
					if (isWorkflowParked(result.success)) {
						return { kind: "waiting", steps } satisfies GraphOutcome
					}
					yield* append({
						node: id,
						type: "run",
						exit: "out",
						...childRun,
						output: result.success,
					})
					at = node.then.out
				} else {
					const failure = result.failure
					yield* append({
						node: id,
						type: "run",
						exit: "error",
						...childRun,
						error: { type: failure.error_type, message: failure.message },
					})
					if (node.then.error === null) {
						return { kind: "failed", steps, ...failure } satisfies GraphOutcome
					}
					at = node.then.error
				}
				continue
			}
			if (node.type === "http" || node.type === "code" || node.type === "tool") {
				const action = renderAction<R>(
					activity,
					node,
					context(),
					inputs,
					effects,
					graph.connections,
					previewCode,
				)
				const check = checkAction(node, action)
				let httpRequest: AutomationHttpPreview | undefined
				if (check !== undefined) {
					const checked = yield* Effect.result(check.effect)
					if (Result.isFailure(checked)) {
						return yield* failPreview(id, check.type, checked.failure, action.preview)
					}
					httpRequest = checked.success
				}
				const preview = {
					...(action.preview === undefined ? {} : { action: { node: id, ...action.preview } }),
					...(httpRequest === undefined ? {} : { http_request: httpRequest }),
				}
				if (previewNode !== undefined && (httpRequest !== undefined || node.guard !== undefined)) {
					yield* append({ node: id, type: node.type, exit: null })
					return {
						kind: "waiting",
						steps,
						...preview,
					} satisfies GraphOutcome
				}
				const guarded = yield* Effect.result(
					guardAction(id, node.guard, context(), action.summary, judge, effects, visit, startedAt),
				)
				let result: Result.Result<WorkflowActionResult, WorkflowActionFailure>
				let guard: AutomationRunStep["guard"]
				let callsTool = false
				if (Result.isFailure(guarded)) {
					result = Result.fail(guarded.failure)
				} else {
					guard = guarded.success.guard
					const { verdict } = guarded.success
					if (verdict === "parked") {
						return { kind: "waiting", steps } satisfies GraphOutcome
					}
					if (verdict !== "run") {
						yield* append({
							node: id,
							type: node.type,
							exit: verdict,
							...(guard === undefined ? {} : { guard }),
						})
						if (verdict === "cancelled") {
							return { kind: "cancelled", steps } satisfies GraphOutcome
						}
						at = node.then.refused ?? null
						continue
					}
					if (action.execute === undefined) {
						yield* append({
							node: id,
							type: node.type,
							exit: null,
							...(guard === undefined ? {} : { guard }),
						})
						return {
							kind: "waiting",
							steps,
							...preview,
						} satisfies GraphOutcome
					}
					callsTool = node.type === "tool" && effects?.recordToolCalls === true
					result = yield* Effect.result(action.execute)
				}
				const trace = {
					node: id,
					type: node.type,
					...(guard === undefined ? {} : { guard }),
					...(callsTool ? { tool_calls: 1 } : {}),
				}
				if (Result.isFailure(result)) {
					const failure = result.failure
					yield* append({
						...trace,
						...(failure.script_calls === undefined ? {} : { script_calls: failure.script_calls }),
						...(failure.attempts === undefined ? {} : { attempts: failure.attempts }),
						exit: "error",
						error: { type: failure.error_type, message: failure.message },
					})
					if (node.then.error === null) {
						return { kind: "failed", steps, ...failure } satisfies GraphOutcome
					}
					at = node.then.error
				} else {
					yield* appendOutput({ ...trace, exit: "out" }, result.success)
					at = node.then.out
				}
				continue
			}
			if (node.type === "if") {
				const taken = node.cases.findIndex((item) => conditionHolds(item.when, context(), inputs))
				const target: string | null | undefined = node.cases[taken]?.then
				const exit = target === undefined ? ELSE_EXIT : `case_${taken + 1}`
				const route = followRepeat(
					repeats,
					id,
					exit,
					target === undefined ? node.else : target,
					node.repeat,
				)
				yield* append(
					{
						node: id,
						type: "if",
						exit,
						...(route.repeat === undefined ? {} : { repeat: route.repeat }),
					},
					undefined,
					route.target,
				)
				at = route.target
				continue
			}
			if (previewNode !== undefined) {
				yield* append({ node: id, type: "decide", exit: null })
				return { kind: "waiting", steps } satisfies GraphOutcome
			}
			const input = renderTemplate(node.input, context(), inputs)
			const judged = yield* Effect.result(judgeQuestion(judge, id, node, input, visit))
			if (Result.isFailure(judged)) {
				const failure = judged.failure
				const onError: string | null | undefined = node.then[ERROR_EXIT]
				const route = followRepeat(repeats, id, ERROR_EXIT, onError ?? null, node.repeat)
				yield* append(
					{
						node: id,
						type: "decide",
						exit: ERROR_EXIT,
						...(route.repeat === undefined ? {} : { repeat: route.repeat }),
						error: { type: failure.error_type, message: failure.message },
					},
					undefined,
					route.target,
				)
				if (onError === undefined) {
					return { kind: "failed", steps, ...failure } satisfies GraphOutcome
				}
				at = route.target
				continue
			}
			const answer = judged.success
			const { probabilities, input_tokens } = answer
			const decided = answerDecision(node.question, probabilities)
			const exit = decided.answer
			const route = followRepeat(repeats, id, exit, node.then[exit] ?? null, node.repeat)
			yield* append(
				{
					node: id,
					type: "decide",
					exit,
					...(route.repeat === undefined ? {} : { repeat: route.repeat }),
					probabilities: decided.probabilities,
					probability: decided.probability,
					...(input_tokens === undefined ? {} : { input_tokens }),
				},
				undefined,
				route.target,
			)
			at = route.target
		}
		if (previewNode !== undefined && steps.length === 1) {
			return { kind: "completed", steps } satisfies GraphOutcome
		}
		if (at !== null) {
			if (spent >= MAX_AUTOMATION_RUN_STEPS) {
				return { kind: "failed", steps, ...stepLimit } satisfies GraphOutcome
			}
			return {
				kind: "failed",
				steps,
				error_type: GRAPH_UNUSABLE,
				message: `The workflow leads to step ${at}, which does not exist. Correct the workflow, then run it again.`,
				unrecoverable: true,
			} satisfies GraphOutcome
		}
		return { kind: "ended", steps } satisfies GraphOutcome
	})
