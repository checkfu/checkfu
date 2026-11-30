import * as stylex from "@stylexjs/stylex"
import type * as React from "react"
import { controlStyles } from "./ui/uicontext/components/compact-dashboard/control-styles.ts"
import type { Style } from "./ui/uicontext/components/compact-dashboard/sx.ts"

export function Callout({
	tone = "info",
	xstyle,
	...props
}: React.ComponentProps<"div"> & { readonly tone?: "info" | "error"; readonly xstyle?: Style }) {
	return (
		<div
			role={tone === "error" ? "alert" : "note"}
			{...stylex.props(controlStyles.callout, controlStyles[tone], xstyle)}
			{...props}
		/>
	)
}
