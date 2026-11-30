import * as stylex from "@stylexjs/stylex"
import type * as React from "react"
import type { Style } from "./ui/uicontext/components/compact-dashboard/sx.ts"

import { mark, markOutline, wordmark } from "./logo-paths.ts"

export function Logo({ xstyle }: { readonly xstyle?: Style }): React.JSX.Element {
	return (
		<svg
			viewBox="48 41 561 134"
			fill="none"
			role="img"
			aria-label="Checkfu"
			{...stylex.props(xstyle)}
			xmlns="http://www.w3.org/2000/svg"
		>
			<mask
				id="checkfu-mark"
				maskUnits="userSpaceOnUse"
				x="49"
				y="42"
				width="80"
				height="132"
				fill="black"
			>
				<rect fill="white" x="49" y="42" width="80" height="132" />
				<path d={mark} />
			</mask>
			<path d={mark} fill="currentColor" />
			<path d={markOutline} fill="currentColor" mask="url(#checkfu-mark)" />
			<path d={wordmark} fill="currentColor" />
		</svg>
	)
}
