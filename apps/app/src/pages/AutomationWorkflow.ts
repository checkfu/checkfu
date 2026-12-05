import { automationWritesFor } from "../resource-writes-api.ts"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import {
	AutomationComparison,
	AutomationGraph as AutomationGraphCodec,
	AutomationNode as AutomationNodeCodec,
	AutomationRunStep,
	DEFAULT_AUTOMATION_GRAPH,
	isDecisionCredentialProvider,
	MAX_AUTOMATION_CONDITIONS,
	MAX_AUTOMATION_IF_CASES,
	MAX_AUTOMATION_NODES,
	MAX_AUTOMATION_TEMPLATE_LENGTH,
	MAX_AUTOMATION_WAIT_SECONDS,
	MAX_WORKFLOW_AGENT_TIMEOUT_SECONDS,
} from "@checkfu/sdk/Schemas"
import { Button, Callout, Field, Input, Select, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "@effect/ui"
import { Html, HtmlCommand } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { ApiError, errorMessage, isSignedOut } from "../api.ts"
import { messageOf } from "../automation-labels.ts"
import { attemptAutomationWrite, automationScopeChanged } from "../automation-write-scope.ts"
import { workflowApi } from "../workflow-api.ts"
import { AgentCredentials } from "../effect-ui/AgentData.ts"
import { valueOf } from "../effect-ui/query-result.ts"
import { simpleChain, successor, WorkflowAgentIdentity } from "../workflow-overview.ts"
import {
	approvalPaths,
	automationWorkflowMap,
	mapTargets,
	forwardDestinations,
} from "./AutomationWorkflowMap.ts"
import {
	agentPaths,
	canHandOff,
	endAgentPaths,
	workflowAgentChecks,
	WorkflowAgentVersion,
} from "./WorkflowAgentStep.ts"
import type { AgentStep } from "./WorkflowAgentStep.ts"
import {
	ConfidenceInput,
	decisionConfidence,
	decisionExitLabel,
	decisionFields,
} from "./AutomationDecisionFields.ts"
import type { DecisionNode } from "./AutomationDecisionFields.ts"
import {
	CriterionDraft,
	CriterionEdit,
	CriterionInput,
	NewCriterionInput,
	OutcomeNameInput,
	criterionKey,
	editDecisionCriteria,
	emptyCriterionDraft,
	hasCriterionDraft,
	outcomeRemovalProblem,
} from "./WorkflowDecisionCriteria.ts"
import {
	DecisionKind,
	decisionKindLabels,
	decisionPlacements,
	insertBeforeAgent,
	insertDecision,
	nextWorkflowStepId,
	repointSimpleStep,
} from "./WorkflowInsertion.ts"
import { automationTrace } from "./AutomationWorkflowTrace.ts"
import { workflowRecipeIds, workflowRecipes } from "./AutomationWorkflowRecipes.ts"

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", gap: space.md },
	row: { display: "flex", flexWrap: "wrap", gap: space.sm, alignItems: "center" },
	node: {
		display: "flex",
		flexDirection: "column",
		gap: space.sm,
		borderInlineStartWidth: 2,
		borderInlineStartStyle: "solid",
		borderInlineStartColor: color.border,
		paddingInlineStart: space.lg,
	},
	branch: {
		display: "grid",
		gap: space.md,
		minWidth: 0,
		padding: space.md,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
		borderRadius: radius.md,
	},
	conditions: {
		display: "grid",
		gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 10rem), 1fr))",
		alignItems: "start",
		gap: space.sm,
	},
	branchSelect: { width: "100%", maxWidth: "24rem" },
	insertSummary: { cursor: "pointer" },
	insertPanel: { display: "grid", gap: space.sm, marginBlockStart: space.sm, maxWidth: "56rem" },
	insertFields: {
		display: "grid",
		gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 15rem), 1fr))",
		gap: space.sm,
	},

	path: { flex: "1 1 10rem", minWidth: 0 },
	source: { fontFamily: font.mono, minHeight: "8rem" },
	detail: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
})

const Sample = Schema.Struct({
	source: Schema.optionalKey(Schema.String),
	event: Schema.optionalKey(Schema.String),
	body: Schema.Json,
})
const Run = Schema.Struct({ id: Schema.String, run: Schema.Finite })
const StepHeading = Html.ref("AutomationWorkflow.stepHeading", "h3")
const BranchHeading = Html.ref("AutomationWorkflow.branchHeading", "h4")
const ComparisonInput = Html.ref("AutomationWorkflow.comparisonInput", "input")
const BranchFocus = Schema.Struct({
	branch: Schema.Finite,
	comparison: Schema.optionalKey(Schema.Finite),
})
const StepTimeoutInput = Html.ref("AutomationWorkflow.stepTimeout", "input")
const AgentModeButton = Html.ref("AutomationWorkflow.agentMode", "button")
const AutomationGraph = Schema.toEncoded(AutomationGraphCodec)
const AutomationNode = Schema.toEncoded(AutomationNodeCodec)
const Outcome = Schema.Struct({
	verdict: Schema.Literals(["agent", "ended", "failed", "waiting", "completed", "cancelled"]),
	steps: Schema.Array(AutomationRunStep),
	text: Schema.NullOr(Schema.String),
	result: Schema.optionalKey(Schema.String),
	error: Schema.NullOr(Schema.Struct({ type: Schema.String, message: Schema.String })),
})
const ToolCheck = Schema.Struct({
	checked: Schema.Finite,
	problems: Schema.Array(Schema.Struct({ node: Schema.String, problem: Schema.String })),
})
const Action = Schema.Literals(["save", "test", "testTools", "useYaml", "showYaml"])
const SaveRecovery = Schema.NullOr(Schema.Literals(["signed-out", "scope-changed"]))
const SavedRevision = Schema.Struct({
	revision: Schema.Finite,
	yaml: Schema.String,
	prompt: Schema.String,
})
const Message = UiSchema.TaggedEnum({
	Close: {},
	KeepEditing: {},
	Discard: {},
	Recipe: { id: Schema.Literals(workflowRecipeIds) },
	ToggleMap: {},
	SelectNode: { node: Schema.String },
	Yaml: { text: Schema.String },
	Sample: { text: Schema.String },
	Prompt: { text: Schema.String },
	AddCondition: {},
	ChooseDecisionKind: { kind: DecisionKind },
	ChooseDecisionPosition: { position: Schema.String },
	InsertDecision: {},
	Replace: { id: Schema.String, node: AutomationNode, focus: Schema.optionalKey(BranchFocus) },
	StepTimeout: { id: Schema.String, value: Schema.String },
	FocusStepTimeout: { id: Schema.String },
	AgentWait: { id: Schema.String, wait: Schema.Boolean },
	DecisionConfidence: { id: Schema.String, value: Schema.String },
	FocusDecisionConfidence: { id: Schema.String },
	DraftCriterion: {
		id: Schema.String,
		field: Schema.Literals(["name", "criterion"]),
		value: Schema.String,
	},
	EditCriterion: { id: Schema.String, edit: CriterionEdit },
	ClearCriterion: { id: Schema.String },
	Remove: { id: Schema.String },
	Reference: { reference: Schema.String },
	Submit: { action: Action },
	Loaded: { source: Sample },
	Load: { run: Schema.String },
	Tested: { result: Outcome },
	ToolsChecked: { result: ToolCheck },
	Decoded: { graph: AutomationGraph },
	YamlOpened: { yaml: Schema.String },
	Saved: {},
	ReviewSave: { resource: SavedRevision, scope: Schema.String },
	SaveFailed: {
		error: Schema.NullOr(Schema.String),
		scope: Schema.NullOr(Schema.String),
		recovery: SaveRecovery,
	},
	Failed: { error: Schema.String },
})
type Message = typeof Message.Type
type Graph = typeof AutomationGraph.Type
type Node = typeof AutomationNode.Type
type ApprovalNode = Extract<Node, { type: "approve" }>
type TimedStep = ApprovalNode | AgentStep
type ConditionNode = Extract<Node, { type: "if" }>
type BranchFocus = typeof BranchFocus.Type
const conditionId = (id: string, branch: number) => `${id}-branch-${branch + 1}`
const comparisonId = (id: string, branch: number, comparison: number) =>
	`${conditionId(id, branch)}-comparison-${comparison + 1}`
const branchExit = (branch: number) => `case_${branch + 1}`

const invalidDecisionConfidence = (graph: Graph, drafts: Readonly<Record<string, string>>) =>
	Object.keys(drafts).find((id) => {
		const node = graph.nodes[id]
		return (
			node?.type === "decide" &&
			decisionConfidence(node.question.type, drafts[id] ?? "") === undefined
		)
	})

const stepTimeoutLimit = (node: TimedStep) =>
	node.type === "agent" ? MAX_WORKFLOW_AGENT_TIMEOUT_SECONDS : MAX_AUTOMATION_WAIT_SECONDS

const stepTimeout = (raw: string, limit: number) => {
	const value = raw.trim()
	if (value === "") {
		return null
	}
	const seconds = Number(value)
	return /^[0-9]+$/u.test(value) && seconds > 0 && seconds <= limit ? seconds : undefined
}

class Submit extends Command.Service<Submit>()("dashboard/SubmitAutomationWorkflow", {
	args: {
		action: Action,
		id: Schema.String,
		revision: Schema.Finite,
		graph: AutomationGraph,
		yaml: Schema.NullOr(Schema.String),
		prompt: Schema.String,
		savedPrompt: Schema.String,
		savedGraph: Schema.String,
		saveScope: Schema.NullOr(Schema.String),
		trigger: Sample,
	},
	success: Message,
}) {
	static readonly layer = this.toLayer(
		({ action, id, revision, graph, yaml, prompt, savedPrompt, savedGraph, saveScope, trigger }) =>
			Effect.promise(async (signal) => {
				try {
					if (action === "showYaml") {
						const { automationGraphYaml } = await import("@checkfu/authoring/document")
						return Message.YamlOpened({ yaml: automationGraphYaml(graph) })
					}
					const config =
						yaml === null
							? graph
							: (await import("@checkfu/authoring/document")).parseAutomationGraph(yaml)
					if (action === "useYaml") {
						return Message.Decoded({ graph: config })
					}
					if (action === "test") {
						const result = await workflowApi.test({ ...config, text: prompt, trigger }, signal)
						return Message.Tested({ result })
					}
					if (action === "testTools") {
						const result = await workflowApi.testTools(config, signal)
						return Message.ToolsChecked({ result })
					}
					const changes = {
						...(canonicalJson(config) === savedGraph ? {} : config),
						...(prompt === savedPrompt
							? {}
							: {
									initial_events: [
										{ type: "user.message", content: [{ type: "text", text: prompt }] },
									] as const,
								}),
					}
					if (Object.keys(changes).length === 0) {
						return Message.Saved()
					}
					const outcome = await attemptAutomationWrite(
						saveScope,
						signal,
						async (client) => {
							const writes = automationWritesFor(client, signal)
							try {
								await writes.update(id, { ...changes, revision })
								return null
							} catch (error) {
								if (
									!(error instanceof ApiError) ||
									error.status !== 409 ||
									automationScopeChanged(error)
								) {
									throw error
								}
								const latest = await writes.retrieve(id)
								if (
									latest.id !== id ||
									latest.status === "archived" ||
									latest.revision <= revision
								) {
									throw error
								}
								if (
									(changes.start === undefined || latest.start === changes.start) &&
									(changes.nodes === undefined ||
										canonicalJson(latest.nodes) === canonicalJson(changes.nodes)) &&
									(changes.initial_events === undefined || messageOf(latest) === prompt)
								) {
									return null
								}
								const { automationGraphYaml } = await import("@checkfu/authoring/document")
								return {
									revision: latest.revision,
									yaml: automationGraphYaml({
										start: latest.start ?? DEFAULT_AUTOMATION_GRAPH.start,
										nodes: latest.nodes ?? DEFAULT_AUTOMATION_GRAPH.nodes,
									}),
									prompt: messageOf(latest),
								}
							}
						},
						{ keepScopeAfterSignOut: true },
					)
					if (outcome._tag === "Saved") {
						return outcome.value === null
							? Message.Saved()
							: Message.ReviewSave({ resource: outcome.value, scope: outcome.scope })
					}
					const recovery = isSignedOut(outcome.error)
						? "signed-out"
						: automationScopeChanged(outcome.error)
							? "scope-changed"
							: null
					return Message.SaveFailed({
						error: recovery === "signed-out" ? null : errorMessage(outcome.error),
						scope: outcome.scope,
						recovery,
					})
				} catch (error) {
					return Message.Failed({ error: errorMessage(error) })
				}
			}),
	)
}

class Load extends Command.Service<Load>()("dashboard/LoadAutomationDelivery", {
	args: { run: Schema.String },
	success: Message,
}) {
	static readonly layer = this.toLayer(({ run }) =>
		Effect.promise(async (signal) => {
			try {
				const delivery = await workflowApi.delivery(run, signal)
				return Message.Loaded({
					source: {
						body: delivery.body,
						source: delivery.source,
						...(delivery.event === null ? {} : { event: delivery.event }),
					},
				})
			} catch (error) {
				if (error instanceof ApiError && error.status === 404) {
					return Message.Loaded({ source: { body: null } })
				}
				return Message.Failed({ error: errorMessage(error) })
			}
		}),
	)
}

const addCondition = (graph: Graph) => {
	const agent = simpleChain(graph)?.at(-1)
	const id = nextWorkflowStepId(graph, "if")
	return agent === undefined || id === undefined
		? undefined
		: insertBeforeAgent(graph, agent, id, {
				type: "if",
				cases: [
					{
						when: { all: [{ value: "{{trigger.body.action}}", op: "equals", to: "opened" }] },
						then: agent,
					},
				],
				else: null,
			})
}

const decisionPosition = (options: ReturnType<typeof decisionPlacements>, value: string | null) => {
	const selected = value ?? (options[0]?.kind === "agent" ? "agent" : "")
	return options.find((option) => option.value === selected)
}

const removeStep = (graph: Graph, id: string) => {
	const node = graph.nodes[id]
	const next = node === undefined ? undefined : successor(node)
	return next === undefined
		? undefined
		: {
				selected: next,
				graph: {
					start: graph.start === id ? next : graph.start,
					nodes: Object.fromEntries(
						Object.entries(graph.nodes)
							.filter(([name]) => name !== id)
							.map(([name, existing]) => [name, repointSimpleStep(existing, id, next)]),
					),
				},
			}
}

const triggerPaths = (root: Schema.Json) => {
	const paths: Array<string> = []
	const add = (path: string, value: Schema.Json, depth: number) => {
		if (paths.length >= 60) {
			return
		}
		paths.push(path)
		if (depth >= 8 || typeof value !== "object" || value === null) {
			return
		}
		for (const [key, child] of Object.entries<Schema.Json>(value).slice(0, 60 - paths.length)) {
			if (/^[a-zA-Z0-9_-]+$/u.test(key)) {
				add(`${path}.${key}`, child, depth + 1)
			}
		}
	}
	add("trigger.body", root, 0)
	return paths
}

const decodeSample = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))
const parseSample = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))
const triggerFieldPicker = (
	h: Html.H<Message>,
	id: string,
	label: string,
	fields: ReadonlyArray<string>,
	busy: boolean,
	pick: (reference: string) => Message,
	selected = "",
) =>
	Field(h, { id, label }, (attrs) => [
		Select(h)
			.attrs(attrs)
			.value(selected)
			.disabled(busy || fields.length === 0)
			.on("change", ({ value }) => (value === "" ? undefined : pick(`{{${value}}}`)))
			.children(
				h.option.attr("value", "").children("Select a field"),
				fields.map((field) => h.option.key(field).attr("value", field).children(field)),
			),
	])
const previewLabel: Record<typeof Outcome.Type.verdict, string> = {
	agent: "Would start agent",
	ended: "Would skip",
	failed: "Would fail",
	waiting: "Would wait",
	completed: "Would complete",
	cancelled: "Cancelled",
}

const comparisonLabels = {
	equals: "Equals",
	not_equals: "Does not equal",
	contains: "Contains",
	exists: "Exists",
	gt: "Greater than",
	gte: "Greater than or equal to",
	lt: "Less than",
	lte: "Less than or equal to",
} satisfies Record<AutomationComparison["op"], string>

const comparisonTypes = [
	{ type: "string", label: "Text", initial: "" },
	{ type: "number", label: "Number", initial: 0 },
	{ type: "boolean", label: "True or false", initial: false },
] as const

const requiresNumericOperand = (op: AutomationComparison["op"]) =>
	op === "gt" || op === "gte" || op === "lt" || op === "lte"

const numericOperand = (value: AutomationComparison["to"]) => {
	if (typeof value === "number") {
		return value
	}
	if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
		return Number(value)
	}
	return undefined
}

function comparisonFields(
	h: Html.H<Message>,
	id: string,
	comparison: AutomationComparison,
	busy: boolean,
	update: (comparison: AutomationComparison) => Message,
) {
	const { value: reference, op, to } = comparison
	const numeric = requiresNumericOperand(op)
	const type =
		numeric || typeof to === "number" ? "number" : typeof to === "boolean" ? "boolean" : "string"
	const shownValue = type === "number" ? numericOperand(to) : to
	const setOperand = (to: NonNullable<AutomationComparison["to"]>) => update({ ...comparison, to })
	const operators = AutomationComparison.fields.op.literals
	return [
		Field(h, { id: `workflow-${id}-operator`, label: "Operator" }, (attrs) => [
			Select(h)
				.attrs(attrs)
				.value(op)
				.disabled(busy)
				.on("change", ({ value }) => {
					const next = operators.find((operator) => operator === value)
					if (next === undefined || next === op) {
						return undefined
					}
					if (next === "exists") {
						return update({ value: reference, op: next })
					}
					const operand = requiresNumericOperand(next) ? (numericOperand(to) ?? 0) : (to ?? "")
					return update({ value: reference, op: next, to: operand })
				})
				.children(
					operators.map((operator) =>
						h.option.key(operator).attr("value", operator).children(comparisonLabels[operator]),
					),
				),
		]),
		op === "exists" || numeric
			? null
			: Field(h, { id: `workflow-${id}-type`, label: "Value type" }, (attrs) => [
					Select(h)
						.attrs(attrs)
						.value(type)
						.disabled(busy)
						.on("change", ({ value }) => {
							const next = comparisonTypes.find((item) => item.type === value)
							return next === undefined || next.type === type ? undefined : setOperand(next.initial)
						})
						.children(
							comparisonTypes.map((item) =>
								h.option.key(item.type).attr("value", item.type).children(item.label),
							),
						),
				]),
		op === "exists"
			? null
			: Field(h, { id: `workflow-${id}-to`, label: "Value" }, (attrs) =>
					type === "boolean"
						? [
								Select(h)
									.attrs(attrs)
									.value(String(to))
									.disabled(busy)
									.on("change", ({ value }) => setOperand(value === "true"))
									.children(
										h.option.attr("value", "true").children("True"),
										h.option.attr("value", "false").children("False"),
									),
							]
						: [
								Input(h)
									.attrs(attrs)
									.attr("type", type === "number" ? "number" : "text")
									.attr("step", "any")
									.value(String(shownValue ?? ""))
									.disabled(busy)
									.on("input", ({ value }) => {
										const operand = type === "number" ? numericOperand(value) : value
										return operand === undefined ? undefined : setOperand(operand)
									}),
							],
				),
	]
}

function conditionComparison(
	h: Html.H<Message>,
	id: string,
	comparison: AutomationComparison,
	fields: ReadonlyArray<string>,
	busy: boolean,
	update: (comparison: AutomationComparison) => Message,
) {
	const setValue = (value: string) => update({ ...comparison, value })
	return [
		Field(
			h,
			{
				id: `workflow-${id}-value`,
				label: "Compare",
				...(fields.length === 0
					? { description: "Enter valid sample JSON below to choose a trigger field." }
					: {}),
			},
			(attrs) => [
				Input(h)
					.ref(ComparisonInput.at(id))
					.attrs(attrs)
					.value(comparison.value)
					.disabled(busy)
					.on("input", ({ value }) => setValue(value)),
			],
		),
		fields.length === 0
			? null
			: triggerFieldPicker(
					h,
					`workflow-${id}-field`,
					"Trigger field",
					fields,
					busy,
					setValue,
					fields.find((field) => comparison.value === `{{${field}}}`),
				),
		...comparisonFields(h, id, comparison, busy, update),
	]
}

function workflowDestination(
	h: Html.H<Message>,
	id: string,
	label: string,
	target: string | null,
	targets: ReadonlyArray<string>,
	busy: boolean,
	update: (target: string | null) => Message,
	repeats = false,
	endLabel = "End workflow",
) {
	return Field(h, { id: `workflow-${id}`, label, style: styles.path }, (attrs) => [
		Select(h)
			.attrs(attrs)
			.value(target ?? "")
			.disabled(busy)
			.on("change", ({ value }) => {
				if (value === "" && !repeats) {
					return update(null)
				}
				return targets.includes(value) ? update(value) : undefined
			})
			.children(
				repeats ? null : h.option.attr("value", "").children(endLabel),
				targets.map((target) => h.option.key(target).attr("value", target).children(target)),
			),
	])
}

function conditionBranches(
	h: Html.H<Message>,
	id: string,
	node: ConditionNode,
	targets: ReadonlyArray<string>,
	fields: ReadonlyArray<string>,
	busy: boolean,
) {
	const update = (node: ConditionNode, focus?: BranchFocus) =>
		Message.Replace({ id, node, ...(focus === undefined ? {} : { focus }) })
	const button = (
		label: string,
		accessibleName: string,
		message: () => Message,
		disabled = false,
	) =>
		Button(h, { size: "sm", variant: "outline" })
			.attr("aria-label", accessibleName)
			.disabled(busy || disabled)
			.on("click", message)
			.children(label)
	const newComparison = { value: "", op: "exists" } as const
	const nextTargets = targets.filter((target) => target !== id)
	const repeat = node.repeat
	const repeatedBranch = node.cases.findIndex((_, index) => branchExit(index) === repeat?.exit)
	const editBranches = (cases: ConditionNode["cases"], branch: number) => {
		// The serialized exit name uses position, but a repeat belongs to the same branch after a move.
		const repeatedCase = node.cases[repeatedBranch]
		const newRepeatIndex = repeatedCase === undefined ? -1 : cases.indexOf(repeatedCase)
		const movedRepeat =
			repeat !== undefined && newRepeatIndex >= 0
				? { ...repeat, exit: branchExit(newRepeatIndex) }
				: repeat
		return update(
			{ ...node, cases, ...(movedRepeat === undefined ? {} : { repeat: movedRepeat }) },
			{ branch },
		)
	}
	const move = (from: number, to: number) => {
		const cases = [...node.cases]
		const [moved] = cases.splice(from, 1)
		if (moved === undefined || to < 0 || to >= node.cases.length) {
			return update(node)
		}
		cases.splice(to, 0, moved)
		return editBranches(cases, to)
	}
	return h.div.attrs(sx(styles.stack)).children(
		h.p
			.attrs(sx(ui.hint))
			.children("Branches run in order. The first match chooses where the run goes."),
		node.cases.map((entry, branch) => {
			const key = conditionId(id, branch)
			const number = branch + 1
			const repeats = repeat?.exit === branchExit(branch)
			const mode = "all" in entry.when ? "all" : "any"
			const comparisons = "all" in entry.when ? entry.when.all : entry.when.any
			const comparisonToAdd = comparisons.at(-1) ?? newComparison
			const updateCase = (replacement: typeof entry, focus?: BranchFocus) =>
				update(
					{
						...node,
						cases: node.cases.map((item, index) => (index === branch ? replacement : item)),
					},
					focus,
				)
			const setComparisons = (
				values: ReadonlyArray<AutomationComparison>,
				match = mode,
				comparison?: number,
			) =>
				updateCase(
					{ ...entry, when: match === "all" ? { all: values } : { any: values } },
					comparison === undefined ? undefined : { branch, comparison },
				)
			return h.section
				.key(key)
				.attrs({ "aria-label": `Branch ${number}`, ...sx(styles.branch) })
				.children(
					h.div.attrs(sx(styles.row)).children(
						h.h4
							.ref(BranchHeading.at(key))
							.attrs({ tabindex: "-1", ...sx(ui.label, ui.fill) })
							.children(`Branch ${number}`),
						button(
							"Move up",
							`Move branch ${number} up`,
							() => move(branch, branch - 1),
							branch === 0,
						),
						button(
							"Move down",
							`Move branch ${number} down`,
							() => move(branch, branch + 1),
							number === node.cases.length,
						),
						button(
							"Remove branch",
							`Remove branch ${number}`,
							() =>
								editBranches(
									node.cases.filter((_, index) => index !== branch),
									Math.min(branch, node.cases.length - 2),
								),
							repeats || node.cases.length === 1,
						),
					),
					Field(
						h,
						{ id: `workflow-${key}-match`, label: "Match", style: styles.branchSelect },
						(attrs) => [
							Select(h)
								.attrs(attrs)
								.value(mode)
								.disabled(busy)
								.on("change", ({ value }) =>
									value === "all" || value === "any"
										? setComparisons(comparisons, value)
										: undefined,
								)
								.children(
									h.option.attr("value", "all").children("All comparisons"),
									h.option.attr("value", "any").children("Any comparison"),
								),
						],
					),
					comparisons.map((comparison, index) => {
						const key = comparisonId(id, branch, index)
						return h.div
							.key(key)
							.attrs({ role: "group", "aria-label": `Comparison ${index + 1}`, ...sx(styles.node) })
							.children(
								h.div
									.attrs(sx(styles.conditions))
									.children(
										...conditionComparison(h, key, comparison, fields, busy, (replacement) =>
											setComparisons(
												comparisons.map((value, current) =>
													current === index ? replacement : value,
												),
											),
										),
									),
								comparisons.length === 1
									? null
									: h.div.children(
											button(
												"Remove comparison",
												`Remove comparison ${index + 1} from branch ${number}`,
												() =>
													setComparisons(
														comparisons.filter((_, current) => current !== index),
														mode,
														Math.min(index, comparisons.length - 2),
													),
											),
										),
							)
					}),
					h.div.children(
						button(
							"Add comparison",
							`Add comparison to branch ${number}`,
							() => setComparisons([...comparisons, comparisonToAdd], mode, comparisons.length),
							comparisons.length >= MAX_AUTOMATION_CONDITIONS,
						),
					),
					h.div
						.attrs(sx(styles.branchSelect))
						.children(
							workflowDestination(
								h,
								`${key}-target`,
								"Go to",
								entry.then,
								repeats ? targets : nextTargets,
								busy,
								(then) => updateCase({ ...entry, then }),
								repeats,
							),
						),
					repeats
						? h.p
								.attrs(sx(ui.hint))
								.children(
									"This branch repeats. To remove it or change its repeat settings, edit the workflow YAML.",
								)
						: null,
				)
		}),
		h.div.children(
			button(
				"Add branch",
				"Add branch",
				() =>
					editBranches(
						[
							...node.cases,
							{
								when: { all: [newComparison] },
								then: repeat?.exit === "else" ? repeat.exhausted : node.else,
							},
						],
						node.cases.length,
					),
				node.cases.length >= MAX_AUTOMATION_IF_CASES,
			),
		),
		h.div
			.attrs(sx(styles.branchSelect))
			.children(
				workflowDestination(
					h,
					`${id}-otherwise`,
					"Otherwise",
					node.else,
					repeat?.exit === "else" ? targets : nextTargets,
					busy,
					(target) => update({ ...node, else: target }),
					repeat?.exit === "else",
				),
			),
	)
}

function stepTimeoutField(
	h: Html.H<Message>,
	id: string,
	node: TimedStep,
	invalidTimeout: string | undefined,
	busy: boolean,
) {
	const timeoutError =
		invalidTimeout === undefined
			? undefined
			: `Enter a whole number between 1 and ${stepTimeoutLimit(node).toLocaleString()} seconds.`
	const agent = node.type === "agent"
	return Field(
		h,
		{
			id: `workflow-${id}-${agent ? "agent-timeout" : "timeout"}`,
			label: agent ? "Turn timeout (seconds)" : "Timeout (seconds)",
			description: agent
				? "Defaults to one hour per turn. The run can expire sooner."
				: "Defaults to 24 hours. The run can expire sooner.",
			...(timeoutError === undefined ? {} : { error: timeoutError }),
		},
		(attrs) => [
			Input(h, { invalid: timeoutError !== undefined })
				.ref(StepTimeoutInput.at(id))
				.attrs({ ...attrs, inputmode: "numeric" })
				.value(invalidTimeout ?? (node.timeout === undefined ? "" : String(node.timeout)))
				.disabled(busy)
				.on("input", ({ value }) => Message.StepTimeout({ id, value })),
		],
	)
}

function approvalFields(
	h: Html.H<Message>,
	id: string,
	node: ApprovalNode,
	targets: ReadonlyArray<string>,
	invalidTimeout: string | undefined,
	busy: boolean,
) {
	const update = (node: ApprovalNode) => Message.Replace({ id, node })
	return [
		Field(h, { id: `workflow-${id}-message`, label: "Approval message" }, (attrs) => [
			Textarea(h)
				.attrs({ ...attrs, rows: "3", maxlength: String(MAX_AUTOMATION_TEMPLATE_LENGTH) })
				.value(node.message)
				.disabled(busy)
				.on("input", ({ value }) => update({ ...node, message: value })),
		]),
		stepTimeoutField(h, id, node, invalidTimeout, busy),
		h.div
			.attrs({ role: "group", "aria-label": "Approval outcomes", ...sx(styles.row) })
			.children(
				approvalPaths.map(([exit, label]) =>
					workflowDestination(h, `${id}-${exit}`, label, node.then[exit], targets, busy, (target) =>
						update({ ...node, then: { ...node.then, [exit]: target } }),
					),
				),
			),
	]
}

function agentFields(
	h: Html.H<Message>,
	id: string,
	node: AgentStep,
	defaultAgent: typeof WorkflowAgentIdentity.Type,
	targets: ReadonlyArray<string>,
	invalidTimeout: string | undefined,
	busy: boolean,
) {
	const update = (node: AgentStep) => Message.Replace({ id, node })
	const then = node.then
	const mode = (wait: boolean, label: string) =>
		Button(h, { size: "sm", variant: "outline" })
			.ref(AgentModeButton.at(id))
			.disabled(busy)
			.on("click", Message.AgentWait({ id, wait }))
			.children(label)
	const agent = node.agent ?? defaultAgent
	return [
		h.div
			.attrs(sx(styles.row))
			.children(
				h.span
					.attrs(sx(ui.label))
					.children(node.agent === undefined ? "Workflow Agent" : "Pinned Agent"),
				WorkflowAgentVersion(h, { key: `${agent.id}:${agent.version}`, props: agent }),
			),
		Field(
			h,
			{
				id: `workflow-${id}-prompt`,
				label: "Step task",
				description: "Leave blank to use the Workflow starting message.",
			},
			(attrs) => [
				Textarea(h)
					.attrs({ ...attrs, rows: "3", maxlength: String(MAX_AUTOMATION_TEMPLATE_LENGTH) })
					.value(node.prompt ?? "")
					.disabled(busy)
					.on("input", ({ value }) => {
						const { prompt: _previous, ...saved } = node
						return update(value === "" ? saved : { ...saved, prompt: value })
					}),
			],
		),
		...(then === undefined
			? [
					h.div
						.attrs(sx(styles.row))
						.children(
							h.span
								.attrs(sx(ui.controlHint))
								.children("The Workflow hands off to the Session when it starts."),
							mode(true, "Wait for the turn"),
						),
				]
			: [
					stepTimeoutField(h, id, node, invalidTimeout, busy),
					h.div
						.attrs({ role: "group", "aria-label": "Agent outcomes", ...sx(styles.insertFields) })
						.children(
							agentPaths.map(([exit, label, endLabel]) => {
								const target = then[exit]
								return target === undefined
									? null
									: workflowDestination(
											h,
											`${id}-${exit}`,
											label,
											target,
											targets,
											busy,
											(target) => update({ ...node, then: { ...then, [exit]: target } }),
											false,
											endLabel,
										)
							}),
						),
					canHandOff(node)
						? h.div.attrs(sx(styles.row)).children(mode(false, "Hand off to the Session"))
						: null,
				]),
		workflowAgentChecks(h, node.criteria),
		h.details.children(
			h.summary.children("Step JSON"),
			h.pre.attrs(sx(styles.detail)).children(JSON.stringify(node, null, 2)),
		),
	]
}

function stepFields(
	h: Html.H<Message>,
	id: string,
	node: Node,
	fields: ReadonlyArray<string>,
	busy: boolean,
	editDecision: (id: string, node: DecisionNode) => ReturnType<typeof decisionFields<Message>>,
) {
	const next = successor(node)
	const update = (changed: Node) => Message.Replace({ id, node: changed })
	const exit = (
		label: string,
		target: string | null | undefined,
		replace: (target: string | null) => Message,
	) =>
		Field(h, { id: `workflow-${id}-${label}`, label }, (attrs) => [
			Select(h)
				.attrs(attrs)
				.value(target === null || target === undefined ? "stop" : "next")
				.disabled(busy || next === undefined)
				.on("change", ({ value }) => replace(value === "next" ? (next ?? null) : null))
				.children(
					h.option.attr("value", "next").children("Continue"),
					h.option.attr("value", "stop").children("Stop"),
				),
		])
	if (node.type === "decide") {
		return [
			...editDecision(id, node),
			h.div
				.attrs(sx(styles.row))
				.children(
					["yes", "no", "unsure"].map((name) =>
						exit(name, node.then[name], (target) =>
							update({ ...node, then: { ...node.then, [name]: target } }),
						),
					),
				),
		]
	}
	if (node.type === "if") {
		const item = node.cases[0]
		const comparison = item !== undefined && "all" in item.when ? item.when.all[0] : undefined
		if (item !== undefined && comparison !== undefined) {
			const setComparison = (updated: AutomationComparison) =>
				update({ ...node, cases: [{ ...item, when: { all: [updated] } }] })
			return [
				...conditionComparison(h, id, comparison, fields, busy, setComparison),
				h.div.attrs(sx(styles.row)).children(
					exit("Match", item.then, (target) =>
						update({ ...node, cases: [{ ...item, then: target }] }),
					),
					exit("Otherwise", node.else, (target) => update({ ...node, else: target })),
				),
			]
		}
	}
	return []
}

const Events = UiSchema.TaggedEnum({ Closed: {}, Saved: { selected: Schema.String } })
const AutomationWorkflow = Html.component({
	name: "AutomationWorkflow",
	props: Schema.Struct({
		id: Schema.String,
		graph: AutomationGraph,
		revision: Schema.Finite,
		prompt: Schema.String,
		agent: WorkflowAgentIdentity,
		archived: Schema.Boolean,
		map: Schema.Boolean,
		selected: Schema.String,
		runs: Schema.Array(Run),
	}),
	model: Schema.Struct({
		map: Schema.Boolean,
		selected: Schema.String,
		graph: AutomationGraph,
		invalidTimeouts: Schema.Record(Schema.String, Schema.String),
		decisionConfidenceDrafts: Schema.Record(Schema.String, Schema.String),
		criterionDrafts: Schema.Record(Schema.String, CriterionDraft),
		decisionInsertKind: DecisionKind,
		decisionInsertPosition: Schema.NullOr(Schema.String),
		prompt: Schema.String,
		source: Schema.NullOr(Schema.String),
		baseSource: Schema.NullOr(Schema.String),
		confirmDiscard: Schema.Boolean,
		sample: Schema.String,
		sampleMeta: Sample,
		preview: Schema.NullOr(Outcome),
		toolCheck: Schema.NullOr(ToolCheck),
		busy: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
		baseRevision: Schema.Finite,
		baseGraph: Schema.String,
		basePrompt: Schema.String,
		saveScope: Schema.NullOr(Schema.String),
		saveRecovery: SaveRecovery,
		saveReview: Schema.NullOr(SavedRevision),
	}),
	message: Message,
	events: Events,
	queries: {
		credentials: {
			query: AgentCredentials,
			args: ({ model }) =>
				Object.values(model.graph.nodes).some((node) => node.type === "decide") ? {} : undefined,
		},
	},
	restore: false,
})
	.make({
		init: ({ props }) => ({
			map: props.map,
			selected: props.selected,
			graph: props.graph,
			invalidTimeouts: {},
			decisionConfidenceDrafts: {},
			criterionDrafts: {},
			decisionInsertKind: "yes_no",
			decisionInsertPosition: null,
			prompt: props.prompt,
			source: null,
			baseSource: null,
			confirmDiscard: false,
			sample: "{}",
			sampleMeta: { body: null },
			preview: null,
			toolCheck: null,
			busy: false,
			error: null,
			baseRevision: props.revision,
			baseGraph: canonicalJson(props.graph),
			basePrompt: props.prompt,
			saveScope: null,
			saveRecovery: null,
			saveReview: null,
		}),
		update: {
			Recipe: ($, { id }) => {
				const recipe = workflowRecipes[id]
				return $.evolve({
					graph: recipe.graph,
					invalidTimeouts: {},
					decisionConfidenceDrafts: {},
					criterionDrafts: {},
					decisionInsertKind: "yes_no",
					decisionInsertPosition: null,
					selected: recipe.graph.start,
					prompt: recipe.prompt ?? $.model.prompt,
					sample: JSON.stringify(recipe.sample, null, 2),
					sampleMeta: { body: recipe.sample },
					preview: null,
					toolCheck: null,
					error: null,
				}).run(HtmlCommand.focus(StepHeading.at(recipe.graph.start), () => Component.noop))
			},
			Close: ($) => {
				const {
					graph,
					baseGraph,
					source,
					baseSource,
					prompt,
					basePrompt,
					invalidTimeouts,
					decisionConfidenceDrafts,
					criterionDrafts,
				} = $.model
				return source !== baseSource ||
					prompt !== basePrompt ||
					canonicalJson(graph) !== baseGraph ||
					Object.keys(invalidTimeouts).length > 0 ||
					Object.values(criterionDrafts).some(hasCriterionDraft) ||
					invalidDecisionConfidence(graph, decisionConfidenceDrafts) !== undefined
					? $.evolve({ confirmDiscard: true })
					: $.emit(Events.Closed())
			},
			KeepEditing: ($) => $.evolve({ confirmDiscard: false }),
			Discard: ($) => $.emit(Events.Closed()),
			ToggleMap: ($) => $.evolve({ map: !$.model.map }),
			SelectNode: ($, { node }) => $.evolve({ selected: node }),
			Yaml: ($, { text }) => $.evolve({ source: text, preview: null, toolCheck: null }),
			Sample: ($, { text }) => $.evolve({ sample: text, preview: null }),
			Prompt: ($, { text }) => $.evolve({ prompt: text, preview: null }),
			AddCondition: ($) => {
				const step = $.model.busy ? undefined : addCondition($.model.graph)
				return step === undefined
					? $.model
					: $.evolve({ ...step, preview: null, toolCheck: null }).run(
							HtmlCommand.focus(StepHeading.at(step.selected), () => Component.noop),
						)
			},
			ChooseDecisionKind: ($, { kind }) => $.evolve({ decisionInsertKind: kind }),
			ChooseDecisionPosition: ($, { position }) => $.evolve({ decisionInsertPosition: position }),
			InsertDecision: ($) => {
				const { busy, graph, map, selected, source, decisionInsertKind, decisionInsertPosition } =
					$.model
				if (busy || source !== null) {
					return $.model
				}
				const id = Object.hasOwn(graph.nodes, selected) ? selected : graph.start
				const placement = decisionPosition(
					decisionPlacements(graph, id, simpleChain(graph) === null || map),
					decisionInsertPosition,
				)
				const step =
					placement === undefined
						? undefined
						: insertDecision(graph, id, decisionInsertKind, placement)
				return step === undefined
					? $.model
					: $.evolve({
							...step,
							decisionInsertKind: "yes_no",
							decisionInsertPosition: null,
							preview: null,
							toolCheck: null,
						}).run(HtmlCommand.focus(StepHeading.at(step.selected), () => Component.noop))
			},
			Replace: ($, { id, node, focus }) => {
				if ($.model.busy) {
					return $.model
				}
				const updated = $.evolve({
					graph: { ...$.model.graph, nodes: { ...$.model.graph.nodes, [id]: node } },
					map: $.model.map || focus !== undefined,
					preview: null,
					toolCheck: null,
				})
				if (focus === undefined) {
					return updated
				}
				return updated.run(
					focus.comparison === undefined
						? HtmlCommand.focus(
								BranchHeading.at(conditionId(id, focus.branch)),
								() => Component.noop,
							)
						: HtmlCommand.focus(
								ComparisonInput.at(comparisonId(id, focus.branch, focus.comparison)),
								() => Component.noop,
							),
				)
			},
			FocusStepTimeout: ($, { id }) =>
				$.evolve({ selected: id }).run(
					HtmlCommand.focus(StepTimeoutInput.at(id), () => Component.noop),
				),
			StepTimeout: ($, { id, value }) => {
				const node = $.model.graph.nodes[id]
				if ($.model.busy || (node?.type !== "approve" && node?.type !== "agent")) {
					return $.model
				}
				const seconds = stepTimeout(value, stepTimeoutLimit(node))
				if (seconds === undefined) {
					return $.evolve({
						invalidTimeouts: { ...$.model.invalidTimeouts, [id]: value },
						preview: null,
						toolCheck: null,
					})
				}
				const { [id]: _draft, ...invalidTimeouts } = $.model.invalidTimeouts
				const { timeout: _previous, ...step } = node
				const next = seconds === null ? step : { ...step, timeout: seconds }
				return $.evolve({
					invalidTimeouts,
					graph: { ...$.model.graph, nodes: { ...$.model.graph.nodes, [id]: next } },
					preview: null,
					toolCheck: null,
				})
			},
			AgentWait: ($, { id, wait }) => {
				const { graph, busy } = $.model
				const node = graph.nodes[id]
				if (
					busy ||
					node?.type !== "agent" ||
					(wait ? node.then !== undefined : !canHandOff(node))
				) {
					return $.model
				}
				const { then: _previous, ...step } = node
				const { [id]: _draft, ...invalidTimeouts } = $.model.invalidTimeouts
				const next = wait ? { ...step, then: endAgentPaths } : step
				return $.evolve({
					graph: { ...graph, nodes: { ...graph.nodes, [id]: next } },
					invalidTimeouts,
					preview: null,
					toolCheck: null,
				}).run(HtmlCommand.focus(AgentModeButton.at(id), () => Component.noop))
			},
			FocusDecisionConfidence: ($, { id }) =>
				$.evolve({ selected: id }).run(
					HtmlCommand.focus(ConfidenceInput.at(id), () => Component.noop),
				),
			DecisionConfidence: ($, { id, value }) => {
				const node = $.model.graph.nodes[id]
				if ($.model.busy || node?.type !== "decide") {
					return $.model
				}
				const confidence = decisionConfidence(node.question.type, value)
				const draft = {
					decisionConfidenceDrafts: { ...$.model.decisionConfidenceDrafts, [id]: value },
					preview: null,
					toolCheck: null,
				}
				if (confidence === undefined) {
					return $.evolve(draft)
				}
				const { sure_at: _previous, ...question } = node.question
				const next = confidence === null ? question : { ...question, sure_at: confidence }
				return $.evolve({
					...draft,
					graph: {
						...$.model.graph,
						nodes: { ...$.model.graph.nodes, [id]: { ...node, question: next } },
					},
				})
			},
			DraftCriterion: ($, { id, field, value }) => {
				if ($.model.busy) {
					return $.model
				}
				const draft = $.model.criterionDrafts[id] ?? emptyCriterionDraft
				return $.evolve({
					criterionDrafts: { ...$.model.criterionDrafts, [id]: { ...draft, [field]: value } },
				})
			},
			EditCriterion: ($, { id, edit }) => {
				const { graph, busy, criterionDrafts } = $.model
				if (busy) {
					return $.model
				}
				const change = editDecisionCriteria(
					graph,
					id,
					edit,
					criterionDrafts[id] ?? emptyCriterionDraft,
				)
				if (change === undefined) {
					return $.model
				}
				const { [id]: _draft, ...otherDrafts } = criterionDrafts
				return $.evolve({
					criterionDrafts: change.added ? otherDrafts : criterionDrafts,
					graph: { ...graph, nodes: { ...graph.nodes, [id]: change.node } },
					error: null,
					preview: null,
					toolCheck: null,
				}).run(
					change.focus === undefined
						? HtmlCommand.focus(OutcomeNameInput.at(id), () => Component.noop)
						: HtmlCommand.focus(
								CriterionInput.at(criterionKey(id, change.focus)),
								() => Component.noop,
							),
				)
			},
			ClearCriterion: ($, { id }) => {
				const node = $.model.graph.nodes[id]
				if ($.model.busy || node?.type !== "decide") {
					return $.model
				}
				const { [id]: _draft, ...criterionDrafts } = $.model.criterionDrafts
				return $.evolve({ criterionDrafts, error: null }).run(
					node.question.type === "choose"
						? HtmlCommand.focus(OutcomeNameInput.at(id), () => Component.noop)
						: HtmlCommand.focus(NewCriterionInput.at(id), () => Component.noop),
				)
			},
			Remove: ($, { id }) => {
				const step = $.model.busy ? undefined : removeStep($.model.graph, id)
				const { [id]: _draft, ...decisionConfidenceDrafts } = $.model.decisionConfidenceDrafts
				return step === undefined
					? $.model
					: $.evolve({ ...step, decisionConfidenceDrafts, preview: null, toolCheck: null }).run(
							HtmlCommand.focus(StepHeading.at(step.selected), () => Component.noop),
						)
			},
			Reference: ($, { reference }) =>
				$.evolve({ prompt: $.model.prompt + reference, preview: null }),
			Load: ($, { run }) =>
				run === "" ? $.model : $.evolve({ busy: true, error: null }).run(Load.make({ run })),
			Loaded: ($, { source }) =>
				$.evolve({
					busy: false,
					sampleMeta: source,
					sample: JSON.stringify(source.body, null, 2),
					preview: null,
				}),
			Submit: ($, { action }) => {
				if (
					$.model.busy ||
					Object.keys($.model.invalidTimeouts).length > 0 ||
					invalidDecisionConfidence($.model.graph, $.model.decisionConfidenceDrafts) !==
						undefined ||
					(action === "save" && $.model.saveRecovery === "scope-changed")
				) {
					return $.model
				}
				if (
					$.model.source === null &&
					(action === "save" || action === "test" || action === "showYaml")
				) {
					const draft = Object.entries($.model.criterionDrafts).find(([, draft]) =>
						hasCriterionDraft(draft),
					)
					if (draft !== undefined) {
						const [id] = draft
						return $.evolve({
							selected: id,
							error: `Add or clear the unfinished criteria on ${id} to continue.`,
						}).run(HtmlCommand.focus(StepHeading.at(id), () => Component.noop))
					}
				}
				try {
					const trigger =
						action === "test"
							? { ...$.model.sampleMeta, body: decodeSample($.model.sample) }
							: $.model.sampleMeta
					return $.evolve({
						busy: true,
						error: null,
						...(action === "testTools" ? { toolCheck: null } : {}),
					}).run(
						Submit.make({
							action,
							id: $.props.id,
							revision: $.model.saveReview?.revision ?? $.model.baseRevision,
							graph: $.model.graph,
							yaml: $.model.source,
							prompt: $.model.prompt,
							savedPrompt: $.model.basePrompt,
							savedGraph: $.model.baseGraph,
							saveScope: $.model.saveScope,
							trigger,
						}),
					)
				} catch (error) {
					return $.evolve({ error: errorMessage(error) })
				}
			},
			Tested: ($, { result }) => $.evolve({ busy: false, preview: result }),
			ToolsChecked: ($, { result }) => $.evolve({ busy: false, toolCheck: result }),
			Decoded: ($, { graph }) =>
				$.evolve({
					busy: false,
					graph,
					invalidTimeouts: {},
					decisionConfidenceDrafts: {},
					criterionDrafts: {},
					decisionInsertKind: "yes_no",
					decisionInsertPosition: null,
					source: null,
					baseSource: null,
					preview: null,
					toolCheck: null,
				}),
			YamlOpened: ($, { yaml }) => $.evolve({ busy: false, source: yaml, baseSource: yaml }),
			Saved: ($) => $.emit(Events.Saved({ selected: $.model.selected })),
			ReviewSave: ($, { resource, scope }) =>
				$.evolve({ busy: false, saveScope: scope, saveReview: resource, saveRecovery: null }),
			SaveFailed: ($, { error, scope, recovery }) =>
				$.evolve({ busy: false, error, saveScope: scope, saveRecovery: recovery }),
			Failed: ($, { error }) => $.evolve({ busy: false, error }),
		},
		view: (h, model) => {
			const graph = model.graph
			const hasMcp = Object.values(graph.nodes).some((node) => {
				const step = node.type === "each" ? node.do : node
				return step.type === "tool" && step.target.type === "mcp"
			})
			const order = simpleChain(graph)
			const defaultGraph = canonicalJson(graph) === canonicalJson(DEFAULT_AUTOMATION_GRAPH)
			const showMap = order === null || (model.map && !defaultGraph)
			const selected = Object.hasOwn(graph.nodes, model.selected) ? model.selected : graph.start
			const selectedNode = graph.nodes[selected]
			const placements = decisionPlacements(graph, selected, showMap)
			const placement = decisionPosition(placements, model.decisionInsertPosition)
			const canAddDecision = !model.busy && Object.keys(graph.nodes).length < MAX_AUTOMATION_NODES
			const invalidTimeout = Object.keys(model.invalidTimeouts)[0]
			const invalidConfidence = invalidDecisionConfidence(graph, model.decisionConfidenceDrafts)
			const submitDisabled =
				model.busy || invalidTimeout !== undefined || invalidConfidence !== undefined
			const sample = parseSample(model.sample)
			const fields = sample._tag === "Some" ? triggerPaths(sample.value) : []
			const credentials = (valueOf(h.queries.credentials) ?? []).filter(({ provider }) =>
				isDecisionCredentialProvider(provider),
			)
			const button = (label: string, message: Message, disabled = model.busy) =>
				Button(h, { size: "sm", variant: "outline" })
					.disabled(disabled)
					.on("click", message)
					.children(label)
			const stepHeader = (id: string, node: Node) =>
				h.div.attrs(sx(styles.row)).children(
					h.h3
						.ref(StepHeading.at(id))
						.attrs({ tabindex: "-1", ...sx(ui.label, ui.fill) })
						.children(node.type === "agent" && order !== null ? "Start agent" : id),
					order === null || node.type === "agent"
						? null
						: button("Remove", Message.Remove({ id })).attr("aria-label", `Remove ${id}`),
				)
			const decisionDestination = (id: string, node: DecisionNode, exit: string) => {
				const repeats = node.repeat?.exit === exit
				return workflowDestination(
					h,
					`${id}-${exit}`,
					decisionExitLabel(node.question.type, exit),
					node.then[exit] ?? null,
					Object.keys(graph.nodes).filter((target) => repeats || target !== id),
					model.busy,
					(target) =>
						Message.Replace({ id, node: { ...node, then: { ...node.then, [exit]: target } } }),
					repeats,
				)
			}
			const editDecision = (id: string, node: DecisionNode) =>
				decisionFields(
					h,
					id,
					node,
					credentials,
					model.busy,
					model.decisionConfidenceDrafts[id],
					(node) => Message.Replace({ id, node }),
					(value) => Message.DecisionConfidence({ id, value }),
					{
						draft: model.criterionDrafts[id] ?? emptyCriterionDraft,
						draftChange: (field, value) => Message.DraftCriterion({ id, field, value }),
						clearDraft: Message.ClearCriterion({ id }),
						edit: (edit) => Message.EditCriterion({ id, edit }),
						outcomeRemoval: (option) => outcomeRemovalProblem(graph, id, node, option),
						outcomeDestination: (option) => decisionDestination(id, node, option),
					},
				)
			const mapFields = (id: string, node: Node) => {
				if (node.type === "agent") {
					return agentFields(
						h,
						id,
						node,
						h.props.agent,
						forwardDestinations(graph, id),
						model.invalidTimeouts[id],
						model.busy,
					)
				}
				if (node.type === "approve") {
					return approvalFields(
						h,
						id,
						node,
						Object.keys(graph.nodes).filter((target) => target !== id),
						model.invalidTimeouts[id],
						model.busy,
					)
				}
				if (node.type === "if") {
					return conditionBranches(h, id, node, Object.keys(graph.nodes), fields, model.busy)
				}
				if (node.type === "decide") {
					return [
						...editDecision(id, node),
						h.div
							.attrs({ role: "group", "aria-label": "Decision outcomes", ...sx(styles.row) })
							.children(
								Object.keys(node.then)
									.filter(
										(exit) =>
											node.question.type !== "choose" ||
											!Object.hasOwn(node.question.options, exit),
									)
									.map((exit) => decisionDestination(id, node, exit)),
							),
					]
				}
				if (node.type === "end") {
					return Field(h, { id: `workflow-${id}-result`, label: "Run result" }, (attrs) => [
						Textarea(h)
							.attrs({ ...attrs, rows: "3", maxlength: String(MAX_AUTOMATION_TEMPLATE_LENGTH) })
							.value(node.result ?? "")
							.disabled(model.busy)
							.on("input", ({ value }) =>
								Message.Replace({
									id,
									node: value === "" ? { type: "end" } : { type: "end", result: value },
								}),
							),
					])
				}
				return order !== null
					? stepFields(h, id, node, fields, model.busy, editDecision)
					: h.pre.attrs(sx(styles.detail)).children(JSON.stringify(node, null, 2))
			}
			const text = (
				id: string,
				label: string,
				value: string,
				onInput: (value: string) => Message,
				rows: string,
				source = false,
			) =>
				Field(h, { id, label }, (attrs) => [
					Textarea(h, source ? { style: styles.source } : {})
						.attrs({ ...attrs, rows })
						.value(value)
						.disabled(model.busy)
						.on("input", ({ value }) => onInput(value)),
				])
			return h.section
				.attrs({ "aria-labelledby": "automation-workflow-heading", ...sx(styles.stack) })
				.children(
					h.div
						.attrs(sx(styles.row))
						.children(
							h.h2
								.attrs({ id: "automation-workflow-heading", ...sx(ui.label, ui.fill) })
								.children("Workflow"),
							order === null || defaultGraph || model.source !== null
								? null
								: button(showMap ? "Show list" : "Show map", Message.ToggleMap()),
						),
					model.saveRecovery === "signed-out"
						? Callout(h, "error", [
								h.p.children("Your session expired. Sign in again, then retry the workflow save."),
								h.a
									.attrs({ href: "/sign-in", target: "_blank", rel: "noopener", ...sx(ui.link) })
									.children("Sign in (new tab)"),
							])
						: null,
					model.error === null ? null : Callout(h, "error", [model.error]),
					invalidTimeout === undefined || invalidTimeout === selected
						? null
						: Callout(h, "error", [
								graph.nodes[invalidTimeout]?.type === "agent"
									? "Fix the Agent timeout before saving or testing. "
									: "Fix the approval timeout before saving or testing. ",
								button(`Open ${invalidTimeout}`, Message.FocusStepTimeout({ id: invalidTimeout })),
							]),
					invalidConfidence === undefined || !showMap || invalidConfidence === selected
						? null
						: Callout(h, "error", [
								"Fix the decision confidence before saving or testing. ",
								button(
									`Open ${invalidConfidence}`,
									Message.FocusDecisionConfidence({ id: invalidConfidence }),
								),
							]),
					model.saveReview === null
						? null
						: Callout(h, "info", [
								h.p.children(
									`Revision ${model.saveReview.revision} was saved while you were editing. Review it before applying your edits.`,
								),
								h.details
									.attr("aria-label", "Saved workflow revision")
									.children(
										h.summary.children("View saved workflow and starting message"),
										h.pre.attrs(sx(styles.detail)).children(model.saveReview.yaml),
										h.h3.attrs(sx(ui.label)).children("Saved starting message"),
										h.pre.attrs(sx(styles.detail)).children(model.saveReview.prompt),
									),
							]),
					defaultGraph && model.source === null
						? h.details.children(
								h.summary.children("Start with a recipe"),
								h.ul.attrs(sx(styles.stack)).children(
									workflowRecipeIds.map((id) => {
										const recipe = workflowRecipes[id]
										return h.li
											.key(id)
											.children(
												button(recipe.title, Message.Recipe({ id })),
												h.p.attrs(sx(ui.hint)).children(recipe.description),
											)
									}),
								),
							)
						: null,
					model.source === null
						? h.details.attrs({ id: "workflow-add-decision", ...sx(ui.body) }).children(
								h.summary.attrs(sx(ui.label, styles.insertSummary)).children("Add decision"),
								h.div.attrs(sx(styles.insertPanel)).children(
									h.div.attrs(sx(styles.insertFields)).children(
										Field(
											h,
											{
												id: "workflow-decision-kind",
												label: "Decision type",
												style: styles.path,
											},
											(attrs) => [
												Select(h)
													.attrs(attrs)
													.value(model.decisionInsertKind)
													.disabled(!canAddDecision)
													.on("change", ({ value }) => {
														const kind = DecisionKind.literals.find((kind) => kind === value)
														return kind === undefined
															? undefined
															: Message.ChooseDecisionKind({ kind })
													})
													.children(
														DecisionKind.literals.map((kind) =>
															h.option
																.key(kind)
																.attr("value", kind)
																.children(decisionKindLabels[kind]),
														),
													),
											],
										),
										Field(
											h,
											{
												id: "workflow-decision-position",
												label: "Insert on route",
												style: styles.path,
											},
											(attrs) => [
												Select(h)
													.attrs(attrs)
													.value(placement?.value ?? "")
													.disabled(!canAddDecision)
													.on("change", ({ value }) =>
														Message.ChooseDecisionPosition({ position: value }),
													)
													.children(
														h.option.attr("value", "").children("Choose a route"),
														placements.map(({ value, label }) =>
															h.option.key(value).attr("value", value).children(label),
														),
													),
											],
										),
									),
									h.div.children(
										button(
											"Insert decision",
											Message.InsertDecision(),
											!canAddDecision || placement === undefined,
										),
									),
								),
							)
						: null,
					model.source !== null
						? [
								text(
									"workflow-yaml",
									"Workflow YAML",
									model.source,
									(text) => Message.Yaml({ text }),
									"12",
									true,
								),
								button("Use YAML in editor", Message.Submit({ action: "useYaml" })),
							]
						: showMap
							? [
									automationWorkflowMap(
										h,
										Object.entries(graph.nodes).map(([id, node]) => ({
											id,
											type: node.type,
											...mapTargets(node),
										})),
										selected,
										(node) => Message.SelectNode({ node }),
										model.preview?.steps ?? [],
									),
									selectedNode === undefined
										? null
										: h.section
												.attrs({ "aria-label": "Selected workflow node", ...sx(styles.node) })
												.children(
													stepHeader(selected, selectedNode),
													mapFields(selected, selectedNode),
												),
								]
							: h.ol.attrs(sx(styles.stack)).children(
									order.map((id) => {
										const node = graph.nodes[id]
										return node === undefined
											? null
											: h.li
													.key(id)
													.attrs(sx(styles.node))
													.children(
														stepHeader(id, node),
														...stepFields(h, id, node, fields, model.busy, editDecision),
													)
									}),
								),
					[
						h.div
							.attrs(sx(styles.row))
							.children(
								...(model.source !== null || order === null
									? []
									: [
											button(
												"Add condition",
												Message.AddCondition(),
												model.busy || order.length >= MAX_AUTOMATION_NODES,
											),
										]),
								model.source === null
									? button(
											"Edit workflow YAML",
											Message.Submit({ action: "showYaml" }),
											submitDisabled,
										)
									: null,
							),
						text(
							"workflow-prompt",
							"Starting message",
							model.prompt,
							(text) => Message.Prompt({ text }),
							"3",
						),
						triggerFieldPicker(
							h,
							"workflow-reference",
							"Insert a trigger field in the starting message",
							fields,
							model.busy,
							(reference) => Message.Reference({ reference }),
						),
						h.h3.attrs(sx(ui.label)).children("Try it"),
						h.p
							.attrs(sx(ui.muted))
							.children(
								"Preview the path and starting message with sample data. Decision questions use the configured model.",
							),
						h.props.runs.length === 0
							? null
							: Field(
									h,
									{ id: "workflow-past-delivery", label: "Load input from a run" },
									(attrs) => [
										Select(h)
											.attrs(attrs)
											.value("")
											.disabled(model.busy)
											.on("change", ({ value }) => Message.Load({ run: value }))
											.children(
												h.option.attr("value", "").children("Select a run"),
												...h.props.runs.map(({ id, run }) =>
													h.option.key(id).attr("value", id).children(`Run #${run}`),
												),
											),
									],
								),
						text(
							"workflow-sample",
							"Sample trigger body (JSON)",
							model.sample,
							(text) => Message.Sample({ text }),
							"5",
							true,
						),
						h.div.attrs(sx(styles.row)).children(
							button("Test workflow", Message.Submit({ action: "test" }), submitDisabled),
							model.source !== null || hasMcp
								? button("Check MCP tools", Message.Submit({ action: "testTools" }), submitDisabled)
								: null,
							Button(h, { size: "sm" })
								.disabled(
									submitDisabled || h.props.archived || model.saveRecovery === "scope-changed",
								)
								.on("click", Message.Submit({ action: "save" }))
								.children(
									model.saveRecovery === "signed-out"
										? "Retry save"
										: model.saveReview !== null
											? `Save my edits to revision ${model.saveReview.revision}`
											: model.saveScope !== null
												? "Retry save"
												: "Save workflow",
								),
							Button(h, { size: "sm", variant: "outline" })
								.attr("aria-expanded", String(model.confirmDiscard))
								.disabled(model.busy)
								.on("click", Message.Close())
								.children("Cancel"),
						),
						model.confirmDiscard
							? Callout(h, "info", [
									h.p.children("Discard the unsaved workflow changes?"),
									h.div
										.attrs(sx(styles.row))
										.children(
											button("Keep editing", Message.KeepEditing()),
											button("Discard changes", Message.Discard()),
										),
								])
							: null,
						model.busy ? h.p.attr("role", "status").children("Working…") : null,
						model.toolCheck === null
							? null
							: model.toolCheck.problems.length === 0
								? Callout(h, "info", [
										model.toolCheck.checked === 0
											? "This workflow has no MCP tools to check."
											: "All configured MCP tools are available.",
									])
								: Callout(h, "error", [
										h.ul.children(
											model.toolCheck.problems.map(({ node, problem }) =>
												h.li.key(node).children(h.strong.children(node), " — ", problem),
											),
										),
										h.a
											.attrs({ href: "/vaults", target: "_blank", rel: "noopener", ...sx(ui.link) })
											.children("Open Vaults"),
									]),
						model.preview === null
							? null
							: h.section
									.attrs({ "aria-label": "Preview result", ...sx(styles.stack) })
									.children(
										h.h3.children(
											model.preview.verdict === "waiting" &&
												model.preview.steps.at(-1)?.type === "http"
												? "Would send HTTP request"
												: previewLabel[model.preview.verdict],
										),
										model.preview.error === null
											? null
											: Callout(h, "error", [model.preview.error.message]),
										automationTrace(h, model.preview.steps),
										model.preview.result === undefined
											? null
											: h.pre.attrs(sx(styles.detail)).children(model.preview.result),
										model.preview.text === null
											? null
											: h.pre.attrs(sx(styles.detail)).children(model.preview.text),
									),
					],
				)
		},
	})
	.pipe(Component.provide([Submit.layer, Load.layer, AgentCredentials.layer]))

const decodeGraph = Schema.decodeUnknownOption(AutomationGraph)

export const AutomationWorkflowEditor = Html.component({
	name: "AutomationWorkflowEditor",
	props: Schema.Struct({
		id: Schema.String,
		definition: Schema.JsonObject,
		revision: Schema.Finite,
		prompt: Schema.String,
		agent: WorkflowAgentIdentity,
		archived: Schema.Boolean,
		map: Schema.Boolean,
		selected: Schema.String,
		runs: Schema.Array(Run),
	}),
	model: Schema.Null,
	message: Events,
	events: Events,
	restore: false,
}).make({
	init: () => null,
	update: ($, message) => $.emit(message),
	view: (h) => {
		const { definition, ...props } = h.props
		const graph = decodeGraph(definition)
		return graph._tag === "Some"
			? AutomationWorkflow(h, {
					props: { ...props, graph: graph.value },
					onEmit: {
						Closed: () => Events.Closed(),
						Saved: ({ selected }) => Events.Saved({ selected }),
					},
				})
			: h.div.children(
					Callout(h, "error", ["The saved workflow is invalid."]),
					Button(h, { variant: "outline" }).on("click", Events.Closed()).children("Close"),
				)
	},
})
