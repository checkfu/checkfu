import { AutomationId, MAX_AUTOMATION_WAIT_SECONDS } from "@checkfu/sdk/Schemas"
import type { AutomationNode } from "@checkfu/sdk/Schemas"
import { Button, Callout, Field, Input, Select, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Schema } from "effect"
import {
	EndpointAutomationChoices,
	ReloadEndpointAutomationChoices,
} from "../effect-ui/InboundData.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { distinctOptionLabels } from "../option-labels.ts"

export type ChildNode = Extract<typeof AutomationNode.Encoded, { type: "run" }>
export const ChildDraft = Schema.Struct({
	automation: Schema.String,
	input: Schema.String,
	timeout: Schema.String,
})
type ChildDraft = typeof ChildDraft.Type
export const emptyChildDraft: ChildDraft = { automation: "", input: "", timeout: "" }
const decodeInput = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))
const validId = Schema.is(AutomationId)

export const childDraftOf = (
	node: Pick<ChildNode, "automation_id" | "input" | "timeout">,
): ChildDraft => ({
	automation: node.automation_id,
	input: node.input === undefined ? "" : JSON.stringify(node.input, null, 2),
	timeout: node.timeout === undefined ? "" : String(node.timeout),
})

const timeoutProblem = (value: string) => {
	const timeout = Number(value)
	return value !== "" &&
		(!/^\d+$/u.test(value) || timeout < 1 || timeout > MAX_AUTOMATION_WAIT_SECONDS)
		? `Enter a whole number between 1 and ${MAX_AUTOMATION_WAIT_SECONDS.toLocaleString()} seconds.`
		: undefined
}

export function childNodeOf(draft: ChildDraft, parent: string): ChildNode | undefined {
	const input = draft.input.trim() === "" ? undefined : decodeInput(draft.input)
	if (
		!validId(draft.automation) ||
		draft.automation === parent ||
		input?._tag === "None" ||
		timeoutProblem(draft.timeout) !== undefined
	) {
		return undefined
	}
	return {
		type: "run",
		automation_id: draft.automation,
		...(input === undefined ? {} : { input: input.value }),
		...(draft.timeout === "" ? {} : { timeout: Number(draft.timeout) }),
		then: { out: null, error: null },
	}
}

const Events = UiSchema.TaggedEnum({ Changed: { id: Schema.String } })
const Message = UiSchema.TaggedEnum({ Choose: { id: Schema.String }, More: {}, Retry: {} })
const ChildPicker = Html.component({
	name: "WorkflowChildPicker",
	props: Schema.Struct({
		field: Schema.String,
		parent: Schema.String,
		selected: Schema.String,
		busy: Schema.Boolean,
	}),
	model: Schema.Struct({}),
	message: Message,
	events: Events,
	restore: false,
	queries: {
		automations: {
			query: EndpointAutomationChoices,
			args: ({ props }) => (props.selected === "" ? {} : { selected: props.selected }),
		},
	},
})
	.make({
		init: () => ({}),
		update: {
			Choose: ($, { id }) => $.emit(Events.Changed({ id })),
			More: ($) => $.loadMore("automations"),
			Retry: ($) =>
				$.run(
					ReloadEndpointAutomationChoices.make(
						$.props.selected === "" ? {} : { selected: $.props.selected },
					),
				),
		},
		view: (h) => {
			const { field, parent, selected, busy } = h.props
			const query = h.queries.automations
			const page = valueOf(query)
			const choices = (page?.items ?? []).filter(({ id }) => id !== parent)
			const choiceLabel = distinctOptionLabels(choices.map(({ id, name }) => ({ id, text: name })))
			const unavailable = selected !== "" && !choices.some(({ id }) => id === selected)
			const problem = errorOf(query)
			return h.div.children(
				Field(
					h,
					{
						id: `${field}-automation`,
						label: "Automation to run",
						description: "This step waits for the other Automation to finish.",
					},
					(attrs) => [
						Select(h)
							.attrs(attrs)
							.value(selected)
							.disabled(busy)
							.on("change", ({ value }) => Message.Choose({ id: value }))
							.children(
								h.option
									.attr("value", "")
									.children(query.waiting ? "Loading Automations…" : "Choose an Automation"),
								unavailable
									? h.option.attr("value", selected).children("Saved Automation unavailable")
									: null,
								choices.map(({ id, name }) =>
									h.option
										.key(id)
										.attr("value", id)
										.children(choiceLabel({ id, text: name })),
								),
							),
					],
				),
				problem === undefined ? null : Callout(h, "error", [problem.message]),
				problem === undefined
					? null
					: Button(h, { variant: "outline", size: "sm" })
							.disabled(busy)
							.on("click", Message.Retry())
							.children("Retry loading Automations"),
				page !== undefined && page.more._tag !== "End"
					? Button(h, { variant: "outline", size: "sm" })
							.disabled(busy)
							.on("click", Message.More())
							.children("Load more Automations")
					: null,
			)
		},
	})
	.pipe(Component.provide([EndpointAutomationChoices.layer, ReloadEndpointAutomationChoices.layer]))

export function workflowChildFields<M>(
	h: Html.H<M>,
	field: string,
	parent: string,
	draft: ChildDraft,
	busy: boolean,
	edit: (next: ChildDraft) => M,
) {
	const inputError = draft.input.trim() !== "" && decodeInput(draft.input)._tag === "None"
	const timeoutError = timeoutProblem(draft.timeout)
	return [
		ChildPicker(h, {
			key: field,
			props: { field, parent, selected: draft.automation, busy },
			onEmit: { Changed: ({ id }) => edit({ ...draft, automation: id }) },
		}),
		Field(
			h,
			{
				id: `${field}-input`,
				label: "Child input (optional)",
				description: "Enter JSON. Templates in string values can reference this run’s data.",
				...(inputError ? { error: "Enter valid JSON for the child input." } : {}),
			},
			(attrs) => [
				Textarea(h, { invalid: inputError, style: ui.code })
					.attrs({ ...attrs, rows: "4", spellcheck: "false" })
					.value(draft.input)
					.disabled(busy)
					.on("input", ({ value }) => edit({ ...draft, input: value })),
			],
		),
		Field(
			h,
			{
				id: `${field}-timeout`,
				label: "Timeout (seconds, optional)",
				...(timeoutError === undefined ? {} : { error: timeoutError }),
			},
			(attrs) => [
				Input(h, { invalid: timeoutError !== undefined })
					.attrs({ ...attrs, inputmode: "numeric" })
					.value(draft.timeout)
					.disabled(busy)
					.on("input", ({ value }) => edit({ ...draft, timeout: value })),
			],
		),
		draft.automation === parent
			? h.p.attrs(sx(ui.controlError)).children("Choose a different Automation.")
			: null,
	]
}
