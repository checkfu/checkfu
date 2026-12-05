import {
	cloudflareDecisionModel,
	MAX_AUTOMATION_CRITERION_LENGTH,
	MAX_AUTOMATION_QUESTION_LENGTH,
	MAX_AUTOMATION_TEMPLATE_LENGTH,
} from "@checkfu/sdk/Schemas"
import type { AutomationNode, AutomationQuestion } from "@checkfu/sdk/Schemas"
import { Field, Input, Select, Textarea } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Html } from "@effect/ui/html"
import type { CredentialChoice } from "../model-provider-credentials.ts"

const styles = stylex.create({
	fields: {
		display: "grid",
		gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 17rem), 1fr))",
		gap: space.sm,
		alignItems: "start",
	},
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

const confidenceText = (value: number | undefined) => {
	if (value === undefined) {
		return ""
	}
	const percent = value * 100
	const rounded = Number(percent.toPrecision(15))
	return String(rounded / 100 === value ? rounded : percent)
}

function criteriaFields<M>(
	h: Html.H<M>,
	id: string,
	question: AutomationQuestion,
	busy: boolean,
	update: (question: AutomationQuestion) => M,
) {
	const field = (key: string, label: string, current: string, replace: (text: string) => M) =>
		Field(h, { id: `workflow-${id}-${key}`, label }, (attrs) => [
			Textarea(h)
				.attrs({ ...attrs, rows: "2", maxlength: String(MAX_AUTOMATION_CRITERION_LENGTH) })
				.value(current)
				.disabled(busy)
				.on("input", ({ value }) => replace(value)),
		])
	switch (question.type) {
		case "yes_no":
			return (["yes", "no"] as const).map((answer) =>
				field(
					`criterion-${answer}`,
					`Criteria for ${answer} (optional)`,
					question[answer] ?? "",
					(value) => {
						const { [answer]: _previous, ...config } = question
						return update(value === "" ? config : { ...config, [answer]: value })
					},
				),
			)
		case "choose":
			return Object.entries(question.options).map(([option, criterion]) =>
				field(`criterion-${option}`, `Criteria for ${option}`, criterion, (value) =>
					update({ ...question, options: { ...question.options, [option]: value } }),
				),
			)
		case "score":
			return [
				...question.levels.map((criterion, level) =>
					field(`level-${level}`, `Level ${level}`, criterion, (value) =>
						update({
							...question,
							levels: question.levels.map((current, index) => (index === level ? value : current)),
						}),
					),
				),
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
	busy: boolean,
	draft: string | undefined,
	update: (node: DecisionNode) => M,
	writeConfidence: (value: string) => M,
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
			]),
		),
		h.div
			.attrs(sx(styles.fields))
			.children(
				criteriaFields(h, id, node.question, busy, (question) => update({ ...node, question })),
			),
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
