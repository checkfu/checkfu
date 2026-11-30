import * as stylex from "@stylexjs/stylex"
import type * as React from "react"
import {
	buttonSizes,
	buttonVariants,
	controlStyles,
} from "./ui/uicontext/components/compact-dashboard/control-styles.ts"
import type {
	ButtonSize,
	ButtonVariant,
} from "./ui/uicontext/components/compact-dashboard/control-styles.ts"
import type { Style } from "./ui/uicontext/components/compact-dashboard/sx.ts"

interface ButtonOptions {
	readonly variant?: ButtonVariant
	readonly size?: ButtonSize
	readonly xstyle?: Style
}

export const buttonProps = ({
	xstyle,
	variant = "default",
	size = "default",
}: ButtonOptions = {}) =>
	stylex.props(controlStyles.button, buttonVariants[variant], buttonSizes[size], xstyle)

export function Button({
	xstyle,
	variant,
	size,
	type,
	...props
}: React.ComponentProps<"button"> & ButtonOptions): React.JSX.Element {
	return (
		<button
			type={type === "submit" ? "submit" : type === "reset" ? "reset" : "button"}
			{...stylex.props(
				controlStyles.button,
				buttonVariants[variant ?? "default"],
				buttonSizes[size ?? "default"],
				xstyle,
			)}
			{...props}
		/>
	)
}
