import * as stylex from "@stylexjs/stylex"
import { space } from "@checkfu/ui/tokens.stylex"
import { buttonProps } from "@checkfu/ui/button"
import { Link } from "@tanstack/react-router"
import type * as React from "react"

const styles = stylex.create({
	navigation: {
		display: "flex",
		gap: space.md,
	},
})

export function Pager({
	next,
	paged,
	filters,
}: {
	readonly next: string | null
	readonly paged: boolean
	readonly filters?: Readonly<Record<string, string | undefined>>
}): React.JSX.Element | null {
	if (next === null && !paged) {
		return null
	}
	return (
		<nav aria-label="Pages" {...stylex.props(styles.navigation)}>
			{paged ? (
				<Link {...buttonProps({ variant: "outline", size: "sm" })} to="." search={filters ?? {}}>
					Newest
				</Link>
			) : null}
			{next === null ? null : (
				<Link
					{...buttonProps({ variant: "outline", size: "sm" })}
					to="."
					search={{ ...filters, page: next }}
				>
					Older
				</Link>
			)}
		</nav>
	)
}
