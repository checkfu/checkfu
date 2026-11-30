import type { Html } from "@effect/ui/html"
import type { View } from "@effect/ui"
import { buttonSizes, buttonVariants, controlStyles } from "./control-styles.ts"
import type { ButtonSize, ButtonVariant } from "./control-styles.ts"
import { ui } from "./layout-styles.ts"
import { sx } from "./sx.ts"
import type { Style } from "./sx.ts"

interface ButtonOptions {
	readonly variant?: ButtonVariant
	readonly size?: ButtonSize
	readonly style?: Style
}

const buttonAttrs = ({ variant = "default", size = "default", style }: ButtonOptions) => ({
	...sx(controlStyles.button, buttonVariants[variant], buttonSizes[size], style),
})

export const Button = <M>(
	h: Html.H<M>,
	options: ButtonOptions & { readonly type?: "submit" | "button" } = {},
) => h.button.attrs({ type: options.type ?? "button", ...buttonAttrs(options) })

export const ButtonLink = <M>(h: Html.H<M>, href: string, options: ButtonOptions = {}) =>
	h.a.attrs({ href, ...buttonAttrs(options) })

interface ControlOptions {
	readonly style?: Style
	readonly invalid?: boolean
}

const inputAttrs = ({ style, invalid }: ControlOptions, sizing: Style) => ({
	...sx(controlStyles.input, sizing, invalid === true && controlStyles.invalid, style),
	"aria-invalid": invalid === true ? ("true" as const) : undefined,
})

export const Input = <M>(h: Html.H<M>, options: ControlOptions = {}) =>
	h.input.attrs(inputAttrs(options, controlStyles.line))

export const Select = <M>(h: Html.H<M>, options: ControlOptions = {}) =>
	h.select.attrs(inputAttrs(options, controlStyles.line))

export const Textarea = <M>(h: Html.H<M>, options: ControlOptions = {}) =>
	h.textarea.attrs(inputAttrs(options, controlStyles.multiline))

export const Callout = <M, C extends View.Children<M>>(
	h: Html.H<M>,
	tone: "info" | "error",
	content: C,
) =>
	h.div
		.attrs({
			role: tone === "error" ? "alert" : "note",
			...sx(controlStyles.callout, controlStyles[tone]),
		})
		.children(content)

interface FieldOptions {
	readonly id: string
	readonly label: string
	readonly description?: string
	readonly error?: string
	readonly style?: Style
}

export const Field = <M, C extends View.Children<M>>(
	h: Html.H<M>,
	{ id, label, description, error, style }: FieldOptions,
	input: (attributes: {
		readonly id: string
		readonly "aria-describedby": string | undefined
	}) => C,
) => {
	const describedBy = [
		description === undefined ? undefined : `${id}-description`,
		error === undefined ? undefined : `${id}-error`,
	]
		.filter((part) => part !== undefined)
		.join(" ")
	return h.div
		.attrs(sx(controlStyles.field, style))
		.children(
			h.label.attrs({ for: id, ...sx(ui.label) }).children(label),
			input({ id, "aria-describedby": describedBy || undefined }),
			description === undefined
				? null
				: h.p.attrs({ id: `${id}-description`, ...sx(ui.controlHint) }).children(description),
			error === undefined
				? null
				: h.p.attrs({ id: `${id}-error`, role: "alert", ...sx(ui.controlError) }).children(error),
		)
}
