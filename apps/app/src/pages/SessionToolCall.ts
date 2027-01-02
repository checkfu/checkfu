import { CopyButton } from "@checkfu/ui/clipboard"
import type { Tone } from "@checkfu/ui/chip-styles"
import { Chip } from "@checkfu/ui/collection"
import { Button, Callout, Input, Select, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Component, Mount, UiSchema } from "effect/ui"
import type { View } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema, Stream } from "effect"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { AnswerEdit, AnswerKind } from "../effect-ui/SessionActions.ts"
import { quoteServerText, showArguments, showScript } from "../approval-text.ts"
import { asksForInput, fieldHint, serverForms, serverReply } from "../mcp-elicitation.ts"
import { sessionPath } from "../session-navigation.ts"
import { denialLengthError, MAX_RESULT_LENGTH } from "../text-limits.ts"
import { askUserQuestion, pickedSelection, takesText } from "../tool-answers.ts"
import type { AskUserQuestion } from "../tool-answers.ts"
import { TOOL_REJECTIONS } from "../tool-calls.ts"
import type { ToolCall, ToolCallStatus } from "../tool-calls.ts"
import type { AnswerView } from "./SessionTranscript.ts"
import { VaultAccount, VaultAccountLink } from "./VaultAccountLink.ts"

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", rowGap: space.xs },
	preview: {
		maxHeight: "20rem",
		overflow: "auto",
		borderRadius: radius.md,
		backgroundColor: `color-mix(in oklab, ${color.muted} 60%, transparent)`,
		paddingInline: space.lg,
		paddingBlock: space.md,
		fontFamily: font.mono,
		fontSize: font.control,
		whiteSpace: "pre-wrap",
	},
	answerForm: { display: "flex", flexDirection: "column", rowGap: space.md },
	row: { display: "flex", flexWrap: "wrap", gap: space.md },
	answerOption: { display: "flex", alignItems: "center", gap: space.md, fontSize: font.control },
	card: {
		borderRadius: radius.md,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		paddingInline: space.lg,
		paddingBlock: space.md,
		fontSize: font.control,
		paddingBottom: { default: null, ":open": space.lg },
		scrollMarginBlockStart: "5rem",
	},
	linked: { borderColor: color.blue },
	summary: {
		display: "flex",
		flexWrap: "wrap",
		cursor: "pointer",
		alignItems: "center",
		gap: space.md,
	},
	chip: { marginInlineStart: "auto" },
	callDetails: { marginTop: space.lg, display: "flex", flexDirection: "column", rowGap: space.lg },
})

const statusOf: Record<ToolCallStatus, { readonly label: string; readonly tone: Tone }> = {
	running: { label: "Running", tone: "blue" },
	waiting: { label: "Waiting on you", tone: "yellow" },
	done: { label: "Done", tone: "gray" },
	error: { label: "Failed", tone: "red" },
	rejected: { label: "Not run", tone: "gray" },
	denied: { label: "Denied", tone: "red" },
	cancelled: { label: "Cancelled", tone: "gray" },
}

const hintLabels = [
	["read_only", "Read-only"],
	["destructive", "Destructive"],
	["idempotent", "Idempotent"],
] as const

const permissionReasons: Record<
	NonNullable<ToolCall["permissionSource"]>,
	{ readonly allow: string; readonly ask: string }
> = {
	configured: { allow: "Set on this tool", ask: "Set on this tool" },
	default: { allow: "Toolset default", ask: "Toolset default" },
	annotation: { allow: "Server marks it read-only", ask: "Not marked read-only" },
	method: { allow: "GET or HEAD request", ask: "Changes data (POST, PUT, PATCH or DELETE)" },
}

function serverHints<M>(h: Html.H<M>, call: ToolCall): View.Content<M> | null {
	const hints = hintLabels.flatMap(([key, label]) =>
		call.annotations?.[key] === true ? [Chip(h, label, "neutral")] : [],
	)
	return hints.length === 0
		? null
		: h.div
				.attrs(sx(styles.row))
				.children(h.span.attrs(sx(ui.controlHint)).children("Server says:"), ...hints)
}

function permissionReason<M>(h: Html.H<M>, call: ToolCall, waiting: boolean) {
	if (call.permissionSource === undefined || call.kind !== "mcp") {
		return null
	}
	const reasons = permissionReasons[call.permissionSource]
	return waiting
		? h.p.attrs(sx(ui.controlHint)).children(`Why it asks: ${reasons.ask}.`)
		: call.ranWithoutAsking
			? h.p.attrs(sx(ui.controlHint)).children(`Why it ran without asking: ${reasons.allow}.`)
			: null
}

function block<M>(h: Html.H<M>, label: string, contents: string, truncated = false) {
	return h.div
		.attrs(sx(styles.stack))
		.children(
			h.p.attrs(sx(ui.eyebrow)).children(label),
			h.pre.attrs(sx(styles.preview)).children(contents),
			truncated ? h.p.attrs(sx(ui.controlHint)).children("Shortened in the log.") : null,
		)
}

function questionForm<M>(
	h: Html.H<M>,
	question: AskUserQuestion,
	answer: AnswerView<M>,
	problem: View.Content<M> | null,
): View.Content<M> {
	const options = question.options ?? []
	const tooLong = answer.draft.length > MAX_RESULT_LENGTH
	const empty = answer.selection.length === 0 && answer.draft.trim() === ""
	return h.form
		.attrs(sx(styles.answerForm))
		.on("submit", answer.send("answer"))
		.children(
			h.p.attrs(sx(ui.body)).children(quoteServerText(question.question).text),
			...options.map((option) =>
				h.label
					.key(option.value)
					.attrs(sx(styles.answerOption))
					.children(
						h.input
							.attr("type", question.multi_select === true ? "checkbox" : "radio")
							.attr("name", "ask-user-option")
							.checked(answer.selection.includes(option.value))
							.disabled(answer.disabled)
							.on("change", ({ checked }) =>
								answer.edited({
									selection: pickedSelection(question, answer.selection, option.value, checked),
								}),
							),
						quoteServerText(option.label).text,
					),
			),
			takesText(question)
				? Textarea(h)
						.attrs({
							"aria-label": options.length === 0 ? "Your answer" : "Your answer (optional)",
							placeholder: options.length === 0 ? "Your answer" : "Or answer in your own words",
						})
						.disabled(answer.disabled)
						.value(answer.draft)
						.on("input", ({ value }) => answer.edited({ draft: value }))
				: null,
			tooLong
				? h.p
						.attrs(sx(ui.controlError))
						.children(`At most ${MAX_RESULT_LENGTH.toLocaleString("en-US")} characters.`)
				: null,
			Button(h, { type: "submit", size: "sm" })
				.disabled(answer.disabled || tooLong || empty)
				.children("Send answer"),
			problem,
		)
}

function serverForm<M>(
	h: Html.H<M>,
	call: ToolCall,
	answer: AnswerView<M>,
	problem: View.Content<M> | null,
): View.Content<M> {
	const forms = serverForms(call)
	const result = serverReply(forms, answer.fields, "accept")
	const tooLong = result !== undefined && result.length > MAX_RESULT_LENGTH
	return h.form
		.attrs(sx(styles.answerForm))
		.on("submit", answer.send("result", result))
		.children(
			forms === undefined
				? Callout(h, "error", [
						"This server request cannot be displayed as a form. You can decline it.",
					])
				: forms.map((form) =>
						h.div
							.key(form.key)
							.attrs(sx(styles.answerForm))
							.children(
								h.strong.children(quoteServerText(form.message).text),
								form.fields.map(({ id, name, schema, required }) => {
									const label = quoteServerText(schema.title || name).text
									const hint = fieldHint(schema)
									const options = schema.type === "boolean" ? ["true", "false"] : schema.enum
									const value = answer.fields[id] ?? ""
									return h.label
										.key(id)
										.attrs(sx(styles.stack))
										.children(
											h.span.children(label, required ? "" : " (optional)"),
											options === undefined
												? Input(h)
														.attr("type", schema.type === "string" ? "text" : "number")
														.attr("step", schema.type === "number" ? "any" : undefined)
														.attrs({ "aria-label": label, autocomplete: "off" })
														.disabled(answer.disabled)
														.value(value)
														.on("input", ({ value }) => answer.edited({ fields: { [id]: value } }))
												: Select(h)
														.attr("aria-label", label)
														.disabled(answer.disabled)
														.value(value)
														.on("change", ({ value }) => answer.edited({ fields: { [id]: value } }))
														.children(
															h.option.attr("value", "").children("Choose…"),
															options.map((option) =>
																h.option
																	.key(option)
																	.attr("value", option)
																	.children(quoteServerText(option).text),
															),
														),
											hint === "" ? null : h.span.attrs(sx(ui.controlHint)).children(hint),
											schema.description === undefined
												? null
												: h.span
														.attrs(sx(ui.controlHint))
														.children(quoteServerText(schema.description).text),
										)
								}),
							),
					),
			tooLong
				? h.p
						.attrs(sx(ui.controlError))
						.children("Your answers are too long to send. Shorten them and try again.")
				: null,
			h.div.attrs(sx(styles.row)).children(
				forms === undefined
					? null
					: Button(h, { size: "sm", type: "submit" })
							.disabled(answer.disabled || result === undefined || tooLong)
							.children("Accept"),
				Button(h, { size: "sm", variant: "outline", type: "button" })
					.disabled(answer.disabled)
					.on("click", answer.send("result", serverReply(forms, answer.fields, "decline")))
					.children("Decline"),
			),
			problem,
		)
}

function answerForm<M>(h: Html.H<M>, call: ToolCall, answer: AnswerView<M>): View.Content<M> {
	const problem = answer.error === null ? null : Callout(h, "error", [answer.error])
	if (asksForInput(call)) {
		return serverForm(h, call, answer, problem)
	}
	const question = askUserQuestion(call)
	if (question !== undefined) {
		return questionForm(h, question, answer, problem)
	}
	if (call.kind === "custom") {
		const tooLong = answer.draft.length > MAX_RESULT_LENGTH
		return h.form
			.attrs(sx(styles.answerForm))
			.on("submit", answer.send("result"))
			.children(
				h.p
					.attrs(sx(ui.body))
					.children("Your application runs this tool. Send its result and the agent carries on."),
				Textarea(h)
					.attrs({ "aria-label": "Result", placeholder: "What the tool returned" })
					.disabled(answer.disabled)
					.value(answer.draft)
					.on("input", ({ value }) => answer.edited({ draft: value })),
				h.label.attrs(sx(styles.answerOption)).children(
					h.input
						.attr("type", "checkbox")
						.disabled(answer.disabled)
						.checked(answer.failed)
						.on("change", ({ checked }) => answer.edited({ failed: checked })),
					"The tool failed",
				),
				tooLong
					? h.p
							.attrs(sx(ui.controlError))
							.children(`At most ${MAX_RESULT_LENGTH.toLocaleString("en-US")} characters.`)
					: null,
				Button(h, { type: "submit", size: "sm" })
					.disabled(answer.disabled || tooLong)
					.children("Send result"),
				problem,
			)
	}
	const denialError = denialLengthError(answer.draft)
	const denialErrorId = `tool-denial-error-${call.id}`
	return h.div.attrs(sx(styles.answerForm)).children(
		h.p.attrs(sx(ui.body)).children("The agent wants to run this call. It waits until you answer."),
		Input(h, { invalid: denialError !== undefined })
			.attrs({
				"aria-label": "Reason for denying (optional)",
				"aria-describedby": denialError === undefined ? undefined : denialErrorId,
				placeholder: "Reason for denying (optional; the agent reads it)",
			})
			.disabled(answer.disabled)
			.value(answer.draft)
			.on("input", ({ value }) => answer.edited({ draft: value })),
		denialError === undefined
			? null
			: h.p.attrs({ id: denialErrorId, ...sx(ui.controlError) }).children(denialError),
		h.div.attrs(sx(styles.row)).children(
			Button(h, { size: "sm" })
				.disabled(answer.disabled || call.inputTruncated)
				.on("click", answer.send("allow"))
				.children("Allow"),
			Button(h, { size: "sm", variant: "destructive" })
				.disabled(answer.disabled || denialError !== undefined)
				.on("click", answer.send("deny"))
				.children("Deny"),
		),
		problem,
	)
}

function answerReceipt<M>(h: Html.H<M>, answer: ToolCall["answer"]): View.Content<M> | null {
	switch (answer?.kind) {
		case "allow":
			return answer.editedInput === undefined
				? h.p.attrs(sx(ui.controlHint)).children("You allowed this call.")
				: block(
						h,
						"You changed the input and allowed this call. It ran with",
						showArguments(answer.editedInput).text,
					)
		case "deny":
			return h.p
				.attrs(sx(ui.controlHint))
				.children(`You denied this call${answer.message === "" ? "." : `: ${answer.message}`}`)
		case "result":
			return block(
				h,
				answer.isError ? "Your application reported a failure" : "Your application answered",
				answer.text || "(empty)",
			)
		case undefined:
			return null
	}
}

const Location = Schema.Struct({ id: Schema.String, href: Schema.String, selected: Schema.Boolean })
const ToolSummary = Html.ref("SessionToolCall.summary", "summary")
const RevealPendingTool = Mount.make(
	"dashboard/RevealPendingTool",
	{ args: { request: Schema.Int } },
	(summary: HTMLElement, _args, changes) =>
		Stream.runForEach(Stream.changes(Stream.map(changes, ({ request }) => request)), () =>
			Effect.sync(() => {
				const card = summary.closest("details")
				if (card !== null && summary.isConnected) {
					card.open = true
					summary.focus({ preventScroll: true })
					card.scrollIntoView({ block: "start" })
				}
			}),
		).pipe(Effect.as(Component.noop)),
)

function toolCard<M>(
	h: Html.H<M>,
	call: ToolCall,
	elapsed: number | undefined,
	answer: AnswerView<M> | undefined,
	focus: boolean,
	location: typeof Location.Type | undefined,
	reviewRequest: number | undefined,
	submittedHere: boolean,
	account: typeof VaultAccount.Type | undefined,
) {
	const status =
		call.outcome?.unconfirmed === true
			? { label: "Outcome unconfirmed", tone: "yellow" as const }
			: statusOf[call.status]
	const waiting = call.status === "waiting"
	const elicitation = asksForInput(call)
	const { code, ...besideCode } = call.input
	const script =
		call.name === "codemode" &&
		typeof code === "string" &&
		!(waiting && Object.keys(besideCode).length > 0)
			? code
			: undefined
	const shownInput = script === undefined ? showArguments(call.input) : showScript(script)
	const outcome = call.outcome
	const elapsedLabel = elicitation
		? "Elapsed, including your response"
		: call.kind === "custom"
			? "Elapsed, including application response"
			: call.askedFirst
				? "Elapsed, including approval"
				: "Recorded elapsed"
	const selected = location?.selected === true
	const copyLink =
		location === undefined
			? null
			: h.div.children(
					CopyButton(h, {
						props: {
							value: location.href,
							label: `Copy link to ${call.name} tool call`,
							link: true,
						},
					}),
				)
	const focusSummary =
		reviewRequest === undefined
			? FocusOnMount({ enabled: focus || selected })
			: RevealPendingTool({ request: reviewRequest })
	return h.details
		.attr("id", location?.id)
		.attr("open", waiting || selected || submittedHere ? "" : undefined)
		.attrs(sx(styles.card, selected && styles.linked))
		.children(
			h.summary
				.ref(ToolSummary)
				.attrs({ "aria-current": selected ? "location" : undefined, ...sx(styles.summary) })
				.onMount(focusSummary)
				.children(
					h.span.attrs(sx(ui.code)).children(call.name),
					call.title === undefined
						? null
						: h.span.attrs(sx(ui.muted)).children(quoteServerText(call.title).text),
					call.server === undefined
						? null
						: h.span
								.attrs(sx(ui.muted))
								.children(call.server === "builtin" ? "in the workspace" : `on ${call.server}`),
					call.kind === "custom" && !elicitation && askUserQuestion(call) === undefined
						? h.span.attrs(sx(ui.muted)).children("in your application")
						: null,
					h.span
						.attrs(sx(styles.chip))
						.children(Chip(h, status.label, status.tone, call.status === "running")),
				),
			h.div
				.attrs(sx(styles.callDetails))
				.children(
					elapsed === undefined
						? null
						: h.p
								.attrs(sx(ui.controlHint))
								.children(`${elapsedLabel}: ${(elapsed / 1000).toLocaleString()} s`),
					serverHints(h, call),
					permissionReason(h, call, waiting),
					waiting && elicitation
						? null
						: block(
								h,
								script === undefined ? "Input" : "Script",
								shownInput.text,
								call.inputTruncated,
							),
					waiting && !elicitation && shownInput.changed
						? h.p
								.attrs(sx(ui.controlHint))
								.children(String.raw`Hidden or invisible characters are shown as \u escapes.`)
						: null,
					waiting && !elicitation && call.inputTruncated
						? Callout(h, "error", [
								call.kind === "custom"
									? "The log keeps only part of this input."
									: "The log keeps only part of this input, so you cannot allow the call here. You can deny it.",
							])
						: null,
					call.kind !== "custom" && call.askedFirst && call.answer === undefined && !waiting
						? h.p.attrs(sx(ui.controlHint)).children("This call needed approval.")
						: null,
					call.status === "cancelled"
						? h.p.attrs(sx(ui.controlHint)).children("The turn ended before this call finished.")
						: null,
					outcome?.rejected === undefined
						? null
						: h.p
								.attrs(sx(ui.controlHint))
								.children(`This call did not run: ${TOOL_REJECTIONS[outcome.rejected]}.`),
					waiting && answer !== undefined
						? answerForm(h, call, answer)
						: elicitation && call.answer?.kind === "result"
							? block(h, "Your response", call.answer.text)
							: answerReceipt(h, call.answer),
					outcome === undefined
						? null
						: block(
								h,
								outcome.rejected !== undefined
									? "What the agent was told"
									: outcome.isError
										? "Error"
										: "Result",
								outcome.text || "(empty)",
								outcome.truncated,
							),
					account === undefined ||
						call.server === undefined ||
						outcome === undefined ||
						call.status !== "error"
						? null
						: h.div.children(VaultAccountLink(h, call.server, account)),
					outcome?.subagentSessionId === undefined
						? null
						: h.p.children(
								h.a
									.attr("href", sessionPath(outcome.subagentSessionId, {}))
									.attrs(sx(ui.link))
									.children("Open the subagent's session"),
							),
					copyLink,
				),
		)
}

const Tool = Schema.declare<ToolCall>(
	(value): value is ToolCall =>
		typeof value === "object" &&
		value !== null &&
		"id" in value &&
		typeof value.id === "string" &&
		"kind" in value &&
		"status" in value,
)

const Answer = Schema.Struct({
	fields: Schema.Record(Schema.String, Schema.String),
	draft: Schema.String,
	failed: Schema.Boolean,
	selection: Schema.Array(Schema.String),
	disabled: Schema.Boolean,
	error: Schema.NullOr(Schema.String),
})

const Interaction = UiSchema.TaggedEnum({
	Edited: { edit: AnswerEdit },
	Requested: { kind: AnswerKind, reply: Schema.optionalKey(Schema.String) },
})

export const SessionToolCall = Html.component({
	name: "SessionToolCall",
	props: Schema.Struct({
		call: Tool,
		focus: Schema.optionalKey(Schema.Boolean),
		reviewRequest: Schema.optionalKey(Schema.Int),
		location: Schema.optionalKey(Location),
		elapsed: Schema.NullOr(Schema.Finite),
		answer: Schema.NullOr(Answer),
		account: Schema.optionalKey(VaultAccount),
	}),
	model: Schema.Boolean,
	message: Interaction,
	events: Interaction,
	restore: false,
}).make({
	init: () => false,
	update: ($, message) => {
		if (message._tag !== "Requested") {
			return $.emit(message)
		}
		if (
			$.props.answer === null ||
			$.props.answer.disabled ||
			(asksForInput($.props.call) && message.reply === undefined)
		) {
			return $.model
		}
		return $.set(true)
			.emit(message)
			.run(HtmlCommand.focus(ToolSummary, () => Component.noop))
	},
	view: (h, submittedHere) =>
		toolCard(
			h,
			h.props.call,
			h.props.elapsed ?? undefined,
			h.props.answer === null
				? undefined
				: {
						...h.props.answer,
						edited: (edit) => Interaction.Edited({ edit }),
						send: (kind, reply) =>
							Interaction.Requested({ kind, ...(reply === undefined ? {} : { reply }) }),
					},
			h.props.focus === true,
			h.props.location,
			h.props.reviewRequest,
			submittedHere,
			h.props.account,
		),
})
