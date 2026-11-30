import * as stylex from "@stylexjs/stylex"
import type * as React from "react"
import { chipStyles } from "./chip-styles.ts"
import type { Tone } from "./chip-styles.ts"
import type { Style } from "./sx.ts"

export type { Tone } from "./chip-styles.ts"

export function Chip({
	tone = "neutral",
	live = false,
	xstyle,
	children,
}: {
	readonly tone?: Tone
	readonly live?: boolean
	readonly xstyle?: Style
	readonly children: React.ReactNode
}) {
	return (
		<span {...stylex.props(chipStyles.root, chipStyles[tone], xstyle)}>
			{live ? <span {...stylex.props(chipStyles.dot)} /> : null}
			{children}
		</span>
	)
}
