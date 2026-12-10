import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import type { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { actionLink } from "./Collection.ts"

const styles = stylex.create({
	pagination: { display: "flex", gap: space.md },
})

export const Pager = <M>(
	h: Html.H<M>,
	options: {
		readonly next: string | null
		readonly newest: string | null
		readonly newer?: string | null
		readonly onNavigate: (href: string) => M
	},
) => {
	const { newest, newer = null, next, onNavigate } = options
	return newest === null && newer === null && next === null
		? null
		: h.nav
				.attrs({ "aria-label": "Pages", ...sx(styles.pagination) })
				.children(
					newest === null
						? null
						: actionLink(h, newest, onNavigate(newest), "outline").children("Newest"),
					newer === null
						? null
						: actionLink(h, newer, onNavigate(newer), "outline").children("Newer"),
					next === null ? null : actionLink(h, next, onNavigate(next), "outline").children("Older"),
				)
}
