import * as stylex from "@stylexjs/stylex"
import type * as React from "react"
import { controlStyles } from "./ui/uicontext/components/compact-dashboard/control-styles.ts"
import type { Style } from "./ui/uicontext/components/compact-dashboard/sx.ts"

type StyledControl = { readonly xstyle?: Style }

export function Input({ xstyle, ...props }: React.ComponentProps<"input"> & StyledControl) {
	return (
		<input
			{...props}
			{...stylex.props(
				controlStyles.input,
				controlStyles.line,
				props["aria-invalid"] === true && controlStyles.invalid,
				xstyle,
			)}
		/>
	)
}

export function Textarea({ xstyle, ...props }: React.ComponentProps<"textarea"> & StyledControl) {
	return (
		<textarea
			{...props}
			{...stylex.props(
				controlStyles.input,
				controlStyles.multiline,
				props["aria-invalid"] === true && controlStyles.invalid,
				xstyle,
			)}
		/>
	)
}

export function Select({ xstyle, ...props }: React.ComponentProps<"select"> & StyledControl) {
	return (
		<select
			{...props}
			{...stylex.props(
				controlStyles.input,
				controlStyles.line,
				props["aria-invalid"] === true && controlStyles.invalid,
				xstyle,
			)}
		/>
	)
}
