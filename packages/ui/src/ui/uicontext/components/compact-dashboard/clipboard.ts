import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Redacted, Schema } from "effect"
import { Button } from "./controls.ts"
import { copyStyles } from "./copy-styles.ts"
import { ui } from "./layout-styles.ts"
import { sx } from "./sx.ts"

const ClipboardMessage = UiSchema.TaggedEnum({
	ClickedCopy: {},
	SucceededCopy: { attempt: Schema.Finite },
	FailedCopy: { attempt: Schema.Finite },
	CompletedFeedbackDelay: { attempt: Schema.Finite },
})
const ClipboardValue = Schema.Union([Schema.String, Schema.Redacted(Schema.String)])

class WriteClipboard extends Command.Service<WriteClipboard>()("ui/WriteClipboard", {
	args: { value: ClipboardValue, link: Schema.Boolean, attempt: Schema.Finite },
	success: ClipboardMessage,
	mode: "switch",
}) {
	static readonly layer = this.toLayer(({ value, link, attempt }) =>
		Effect.tryPromise({
			try: () => {
				const text = typeof value === "string" ? value : Redacted.value(value)
				return navigator.clipboard.writeText(link ? new URL(text, location.href).href : text)
			},
			catch: () => "ClipboardUnavailable" as const,
		}).pipe(
			Effect.match({
				onSuccess: () => ClipboardMessage.SucceededCopy({ attempt }),
				onFailure: () => ClipboardMessage.FailedCopy({ attempt }),
			}),
		),
	)
}

const WaitForFeedback = Command.make(
	"WaitForFeedback",
	{
		args: { attempt: Schema.Finite, delay: Schema.Finite },
		mode: "switch",
	},
	({ attempt, delay }) =>
		Effect.sleep(delay).pipe(Effect.as(ClipboardMessage.CompletedFeedbackDelay({ attempt }))),
)

export const CopyButton = Html.component({
	name: "CopyButton",
	props: Schema.Struct({
		value: ClipboardValue,
		label: Schema.String,
		link: Schema.optionalKey(Schema.Boolean),
	}),
	model: Schema.Struct({
		attempt: Schema.Finite,
		feedback: Schema.Literals(["idle", "copied", "failed"]),
	}),
	message: ClipboardMessage,
	restore: false,
})
	.make({
		init: () => ({ attempt: 0, feedback: "idle" }),
		update: {
			ClickedCopy: ($) => {
				const attempt = $.model.attempt + 1
				return $.evolve({ attempt, feedback: "idle" }).run(
					WriteClipboard.make({ value: $.props.value, link: $.props.link ?? false, attempt }),
				)
			},
			SucceededCopy: ($, { attempt }) =>
				$.evolve({ feedback: "copied" }).run(WaitForFeedback.make({ attempt, delay: 1500 })),
			FailedCopy: ($, { attempt }) =>
				$.evolve({ feedback: "failed" }).run(WaitForFeedback.make({ attempt, delay: 5000 })),
			CompletedFeedbackDelay: ($, { attempt }) =>
				attempt === $.model.attempt ? $.evolve({ feedback: "idle" }) : $.model,
		},
		view: (h, { feedback }) =>
			h.span.attrs(sx(copyStyles.host)).children(
				Button(h, { size: h.props.link ? "sm" : "icon-xs", variant: "ghost", style: ui.muted })
					.attr("aria-label", feedback === "copied" ? "Copied" : h.props.label)
					.on("click", ClipboardMessage.ClickedCopy())
					.children(
						h.props.link
							? feedback === "copied"
								? "Copied"
								: "Copy link"
							: h.svg
									.attrs({
										viewBox: "0 0 24 24",
										fill: "none",
										stroke: "currentColor",
										"stroke-width": "2",
										"stroke-linejoin": "round",
										"stroke-linecap": "round",
										"aria-hidden": "true",
										...sx(ui.icon, ui.compactIcon),
									})
									.children(
										h.path.attr(
											"d",
											feedback === "copied" ? "m5 12 4 4L19 6" : "M8 8h12v12H8zM16 4H4v12",
										),
									),
					),
				h.span
					.attrs({
						role: "status",
						...sx(feedback === "failed" ? [copyStyles.toast, ui.body] : ui.visuallyHidden),
					})
					.children(
						feedback === "failed"
							? h.props.link
								? "Could not copy the link."
								: "Could not copy. Select and copy the text manually."
							: feedback === "copied"
								? "Copied"
								: "",
					),
			),
	})
	.pipe(Component.provide(WriteClipboard.layer))
