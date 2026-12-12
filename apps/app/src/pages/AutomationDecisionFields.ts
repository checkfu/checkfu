import { MAX_AUTOMATION_NODE_ID_LENGTH } from "@checkfu/sdk/AutomationRuns"
import {
	cloudflareDecisionModel,
	MAX_AUTOMATION_CHOICES,
	MAX_AUTOMATION_CRITERION_LENGTH,
	MAX_AUTOMATION_QUESTION_LENGTH,
	MAX_AUTOMATION_SCORE_LEVELS,
	MAX_AUTOMATION_TEMPLATE_LENGTH,
} from "@checkfu/sdk/Schemas"
import type { AutomationNode, AutomationQuestion } from "@checkfu/sdk/Schemas"
import { Button, Field, Input, Select, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import type { View } from "effect/ui"
import * as stylex from "@stylexjs/stylex"
import { Html } from "effect/ui/html"
import type { CredentialChoice } from "../model-provider-credentials.ts"
import {
	CriterionInput,
	NewCriterionInput,
	OutcomeNameInput,
	criterionKey,
	hasCriterionDraft,
	levelRemovalProblem,
	outcomeNameProblem,
	validCriterion,
} from "./WorkflowDecisionCriteria.ts"
import type { CriterionDraft, CriterionEdit } from "./WorkflowDecisionCriteria.ts"
import { workflowTextSample } from "./WorkflowSampleArgument.ts"
import type { WorkflowSampleField } from "./WorkflowSampleArgument.ts"

const styles = stylex.create({
	fields: {
		display: "grid",
		gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 17rem), 1fr))",
		gap: space.sm,
		alignItems: "start",
	},
	row: { display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap" },
	criterion: { display: "grid", gap: space.xs, minWidth: 0 },
	outcome: {
		border: `1px solid ${color.border}`,
		borderRadius: radius.md,
		padding: space.md,
		gap: space.sm,
	},
	add: { display: "grid", gap: space.sm },
})

export type DecisionNode = Extract<AutomationNode, { type: "decide" }>

export const ConfidenceInput = Html.ref("AutomationWorkflow.confidence", "input")

export function decisionConfidence(type: AutomationQuestion["type"], raw: string) {
	const text = raw.trim()
	if (text === "") {
		return null
	}
	const probability = Number(text) / 100
	return /^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:e[+-]?[0-9]+)?$/iu.test(text) &&
		(type === "choose" ? probability > 0 : probability >= 0.5) &&
		probability <= 1
		? probability
		: undefined
}

export function decisionExitLabel(type: AutomationQuestion["type"], exit: string) {
	switch (exit) {
		case "unsure":
			return "When unsure"
		case "error":
			return "On error"
		case "pass":
			return type === "score" ? "When passing" : `When ${exit}`
		case "fail":
			return type === "score" ? "When failing" : `When ${exit}`
		default:
			return `When ${exit}`
	}
}

export const confidenceText = (value: number | undefined) => {
	if (value === undefined) {
		return ""
	}
	const percent = value * 100
	const rounded = Number(percent.toPrecision(15))
	return String(rounded / 100 === value ? rounded : percent)
}

interface CriterionControls<M> {
	readonly draft: CriterionDraft
	readonly draftChange: (key: keyof CriterionDraft, value: string) => M
	readonly clearDraft: M
	readonly edit: (edit: CriterionEdit) => M
	readonly outcomeRemoval: (name: string) => string | undefined
	readonly outcomeDestination: (name: string) => View.Content<M>
}

function addCriterion<M>(
	h: Html.H<M>,
	id: string,
	node: DecisionNode,
	busy: boolean,
	controls: CriterionControls<M>,
) {
	const { draft, draftChange, edit } = controls
	const choice = node.question.type === "choose"
	const label = choice ? "Add outcome" : "Add level"
	const nameError = draft.name.trim() === "" ? undefined : outcomeNameProblem(node, draft.name)
	return h.div.attrs({ role: "group", "aria-label": label, ...sx(styles.add) }).children(
		h.div.attrs(sx(styles.fields)).children(
			choice
				? Field(
						h,
						{
							id: `workflow-${id}-outcome-name`,
							label: "Outcome name",
							...(nameError === undefined ? {} : { error: nameError }),
						},
						(attrs) => [
							Input(h, { invalid: nameError !== undefined })
								.ref(OutcomeNameInput.at(id))
								.attrs({
									...attrs,
									placeholder: "needs_review",
									autocapitalize: "off",
									maxlength: String(MAX_AUTOMATION_NODE_ID_LENGTH),
								})
								.value(draft.name)
								.disabled(busy)
								.on("input", ({ value }) => draftChange("name", value)),
						],
					)
				: null,
			Field(
				h,
				{
					id: `workflow-${id}-new-criterion`,
					label: choice ? "New outcome criteria" : "New level criteria",
				},
				(attrs) => [
					Textarea(h)
						.ref(NewCriterionInput.at(id))
						.attrs({ ...attrs, rows: "2", maxlength: String(MAX_AUTOMATION_CRITERION_LENGTH) })
						.value(draft.criterion)
						.disabled(busy)
						.on("input", ({ value }) => draftChange("criterion", value)),
				],
			),
		),
		h.div.attrs(sx(styles.row)).children(
			Button(h, { size: "sm", variant: "outline" })
				.disabled(
					busy ||
						!validCriterion(draft.criterion) ||
						(choice && (draft.name.trim() === "" || nameError !== undefined)),
				)
				.on("click", edit({ type: "add" }))
				.children(label),
			!hasCriterionDraft(draft)
				? null
				: Button(h, { size: "sm", variant: "outline" })
						.disabled(busy)
						.on("click", controls.clearDraft)
						.children("Clear draft"),
		),
	)
}

function criteriaFields<M>(
	h: Html.H<M>,
	id: string,
	node: DecisionNode,
	busy: boolean,
	update: (question: AutomationQuestion) => M,
	controls: CriterionControls<M>,
) {
	const { question } = node
	const field = (key: string, label: string, current: string, replace: (text: string) => M) =>
		Field(h, { id: `workflow-${id}-${key}`, label }, (attrs) => [
			Textarea(h)
				.ref(CriterionInput.at(criterionKey(id, key)))
				.attrs({ ...attrs, rows: "2", maxlength: String(MAX_AUTOMATION_CRITERION_LENGTH) })
				.value(current)
				.disabled(busy)
				.on("input", ({ value }) => replace(value)),
		])
	const remove = (label: string, problem: string | undefined, message: CriterionEdit) =>
		h.div.attrs(sx(styles.row)).children(
			Button(h, { size: "sm", variant: "outline" })
				.attrs({ "aria-label": label, title: problem })
				.disabled(busy || problem !== undefined)
				.on("click", controls.edit(message))
				.children("Remove"),
			problem === undefined ? null : h.span.attrs(sx(ui.controlHint)).children(problem),
		)
	switch (question.type) {
		case "yes_no":
			return [
				h.div.attrs(sx(styles.fields)).children(
					(["yes", "no"] as const).map((answer) =>
						field(
							`criterion-${answer}`,
							`Criteria for ${answer} (optional)`,
							question[answer] ?? "",
							(value) => {
								const { [answer]: _previous, ...config } = question
								return update(value === "" ? config : { ...config, [answer]: value })
							},
						),
					),
				),
			]
		case "choose":
			return [
				h.div.attrs(sx(styles.fields)).children(
					Object.entries(question.options).map(([option, criterion]) =>
						h.div
							.key(option)
							.attrs({
								role: "group",
								"aria-label": `Outcome ${option}`,
								...sx(styles.criterion, styles.outcome),
							})
							.children(
								field(`criterion-${option}`, `Criteria for ${option}`, criterion, (value) =>
									update({ ...question, options: { ...question.options, [option]: value } }),
								),
								controls.outcomeDestination(option),
								Object.keys(question.options).length <= 2
									? null
									: remove(`Remove outcome ${option}`, controls.outcomeRemoval(option), {
											type: "removeOutcome",
											name: option,
										}),
							),
					),
				),
				Object.keys(question.options).length >= MAX_AUTOMATION_CHOICES
					? null
					: addCriterion(h, id, node, busy, controls),
			]
		case "score":
			return [
				h.div.attrs(sx(styles.fields)).children(
					question.levels.map((criterion, level) =>
						h.div
							.key(String(level))
							.attrs(sx(styles.criterion))
							.children(
								field(`level-${level}`, `Level ${level}`, criterion, (value) =>
									update({
										...question,
										levels: question.levels.map((current, index) =>
											index === level ? value : current,
										),
									}),
								),
								question.levels.length <= 2
									? null
									: remove(`Remove level ${level}`, levelRemovalProblem(question, level), {
											type: "removeLevel",
											level,
										}),
							),
					),
				),
				question.levels.length >= MAX_AUTOMATION_SCORE_LEVELS
					? null
					: addCriterion(h, id, node, busy, controls),
				Field(h, { id: `workflow-${id}-pass-at`, label: "First passing level" }, (attrs) => [
					Select(h)
						.attrs(attrs)
						.value(String(question.pass_at))
						.disabled(busy)
						.on("change", ({ value }) => update({ ...question, pass_at: Number(value) }))
						.children(
							question.levels.slice(1).map((_, index) =>
								h.option
									.key(String(index + 1))
									.attr("value", String(index + 1))
									.children(`Level ${index + 1}`),
							),
						),
				]),
			]
	}
}

export function decisionFields<M>(
	h: Html.H<M>,
	id: string,
	node: DecisionNode,
	credentials: ReadonlyArray<CredentialChoice>,
	samples: ReadonlyArray<WorkflowSampleField>,
	busy: boolean,
	draft: string | undefined,
	update: (node: DecisionNode) => M,
	writeConfidence: (value: string) => M,
	controls: CriterionControls<M>,
) {
	const gatewayModel = cloudflareDecisionModel(node.model ?? "") !== undefined
	const value = draft ?? confidenceText(node.question.sure_at)
	const invalid = decisionConfidence(node.question.type, value) === undefined
	const confidenceError =
		node.question.type === "choose"
			? "Enter a percentage above 0 and up to 100."
			: "Enter a percentage between 50 and 100."
	return [
		h.div.attrs(sx(styles.fields)).children(
			Field(h, { id: `workflow-${id}-ask`, label: "Question" }, (attrs) => [
				Textarea(h)
					.attrs({ ...attrs, rows: "2", maxlength: String(MAX_AUTOMATION_QUESTION_LENGTH) })
					.value(node.question.ask)
					.disabled(busy)
					.on("input", ({ value }) =>
						update({ ...node, question: { ...node.question, ask: value } }),
					),
			]),
			Field(h, { id: `workflow-${id}-input`, label: "Question input" }, (attrs) => [
				Textarea(h)
					.attrs({ ...attrs, rows: "2", maxlength: String(MAX_AUTOMATION_TEMPLATE_LENGTH) })
					.value(node.input)
					.disabled(busy)
					.on("input", ({ value }) => update({ ...node, input: value })),
				workflowTextSample(
					h,
					`workflow-${id}-input-sample`,
					"Add a sample field to question input",
					node.input,
					samples,
					busy,
					(input) => update({ ...node, input }),
				),
			]),
		),
		...criteriaFields(h, id, node, busy, (question) => update({ ...node, question }), controls),
		h.div.attrs(sx(styles.fields)).children(
			Field(
				h,
				{
					id: `workflow-${id}-model`,
					label: "Decision model",
					description: "Leave blank to use the default decision model.",
				},
				(attrs) => [
					Input(h)
						.attrs(attrs)
						.value(node.model ?? "")
						.disabled(busy)
						.on("input", ({ value }) => {
							const { model: _previous, provider_credential_id: credential, ...config } = node
							const gateway = cloudflareDecisionModel(value) !== undefined
							return update({
								...config,
								...(value === "" ? {} : { model: value }),
								...(credential === undefined || gateway
									? {}
									: { provider_credential_id: credential }),
							})
						}),
				],
			),
			Field(h, { id: `workflow-${id}-credential`, label: "Decision credential" }, (attrs) => [
				Select(h)
					.attrs(attrs)
					.value(node.provider_credential_id ?? "")
					.disabled(busy || gatewayModel)
					.on("change", ({ value }) => {
						const chosen = credentials.find(({ id }) => id === value)
						const { provider_credential_id: _previous, ...config } = node
						return update(
							chosen === undefined ? config : { ...config, provider_credential_id: chosen.id },
						)
					})
					.children(
						h.option
							.attr("value", "")
							.children(gatewayModel ? "Cloudflare AI Gateway" : "Deployment credential"),
						...(node.provider_credential_id !== undefined &&
						!credentials.some(({ id }) => id === node.provider_credential_id)
							? [
									h.option
										.attr("value", node.provider_credential_id)
										.children("Saved credential unavailable"),
								]
							: []),
						...credentials.map(({ id, display_name }) =>
							h.option.key(id).attr("value", id).children(display_name),
						),
					),
			]),
			Field(
				h,
				{
					id: `workflow-${id}-confidence`,
					label: "Minimum confidence (%)",
					description: "Leave blank to use the default for this question type.",
					...(invalid ? { error: confidenceError } : {}),
				},
				(attrs) => [
					Input(h, { invalid })
						.ref(ConfidenceInput.at(id))
						.attrs({ ...attrs, inputmode: "decimal" })
						.value(value)
						.disabled(busy)
						.on("input", ({ value }) => writeConfidence(value)),
				],
			),
		),
	]
}
