import * as stylex from "@stylexjs/stylex"
import type * as React from "react"
import { shellStyles } from "./ui/uicontext/components/compact-dashboard/shell-styles.ts"

export function AppShell({
	brand,
	nav,
	footer,
	children,
}: {
	readonly brand: React.ReactNode
	readonly nav: React.ReactNode
	readonly footer?: React.ReactNode
	readonly children: React.ReactNode
}): React.JSX.Element {
	return (
		<div {...stylex.props(shellStyles.root)}>
			<aside {...stylex.props(shellStyles.sidebar)}>
				<div {...stylex.props(shellStyles.brand)}>{brand}</div>
				<nav aria-label="Main" {...stylex.props(shellStyles.nav)}>
					{nav}
				</nav>
				{footer === undefined ? null : <div {...stylex.props(shellStyles.footer)}>{footer}</div>}
			</aside>
			<main {...stylex.props(shellStyles.main)}>{children}</main>
		</div>
	)
}
