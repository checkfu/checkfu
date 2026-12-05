import { MAX_AUTOMATION_DELIVERY_BODY_LENGTH } from "@checkfu/domain/Automation/Graph"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import { Button, Field, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Component, UiSchema } from "@effect/ui"
import { Html, HtmlCommand } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Option, Schema } from "effect"

const styles = stylex.create({
	panel: {
		display: "grid",
		gap: space.md,
		padding: space.xl,
		border: `1px solid ${color.border}`,
		borderRadius: radius.lg,
		minWidth: 0,
	},
	actions: { display: "flex", flexWrap: "wrap", gap: space.sm },
})
const InputSource = Html.ref("AutomationRunInput.source", "textarea")
const Message = UiSchema.TaggedEnum({
	Edit: { text: Schema.String },
	Submit: {},
	Cancel: {},
})
const Events = UiSchema.TaggedEnum({
	Submitted: { input: Schema.Json },
	Cancelled: {},
})
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))
const utf8 = new TextEncoder()

function readInput(text: string) {
	const input = decode(text)
	if (Option.isNone(input)) {
		return { error: "Enter valid JSON." } as const
	}
	if (utf8.encode(canonicalJson(input.value)).byteLength > MAX_AUTOMATION_DELIVERY_BODY_LENGTH) {
		return { error: "The input must fit in 64 KiB." } as const
	}
	return { value: input.value } as const
}

export const AutomationRunInput = Html.component({
	name: "AutomationRunInput",
	props: Schema.Struct({ text: Schema.String }),
	model: Schema.Struct({ text: Schema.String, checked: Schema.Boolean }),
	message: Message,
	events: Events,
	restore: false,
}).make({
	init: ($) =>
		$.set({ text: $.props.text, checked: false }).run(
			HtmlCommand.focus(InputSource, () => Component.noop),
		),
	update: {
		Edit: ($, { text }) => $.evolve({ text }),
		Submit: ($) => {
			const input = readInput($.model.text)
			return "error" in input
				? $.evolve({ checked: true }).run(HtmlCommand.focus(InputSource, () => Component.noop))
				: $.emit(Events.Submitted({ input: input.value }))
		},
		Cancel: ($) => $.emit(Events.Cancelled()),
	},
	view: (h, model) => {
		const input = model.checked ? readInput(model.text) : undefined
		const error = input !== undefined && "error" in input ? input.error : undefined
		return h.form
			.attrs({
				id: "automation-run-input",
				"aria-labelledby": "automation-run-input-heading",
				...sx(styles.panel),
			})
			.on("submit", Message.Submit())
			.children(
				h.h2
					.attrs({ id: "automation-run-input-heading", ...sx(ui.label) })
					.children("Run with input"),
				Field(
					h,
					{
						id: "automation-run-json",
						label: "Input (JSON)",
						description: "The Workflow can read this value from trigger.body.",
						...(error === undefined ? {} : { error }),
					},
					(attrs) => [
						Textarea(h, { invalid: error !== undefined, style: ui.code })
							.ref(InputSource)
							.attrs({
								...attrs,
								rows: "6",
								spellcheck: "false",
								autocapitalize: "off",
							})
							.value(model.text)
							.on("input", ({ value }) => Message.Edit({ text: value })),
					],
				),
				h.div
					.attrs(sx(styles.actions))
					.children(
						Button(h, { size: "sm" }).attr("type", "submit").children("Start run"),
						Button(h, { size: "sm", variant: "outline" })
							.on("click", Message.Cancel())
							.children("Cancel"),
					),
			)
	},
})
