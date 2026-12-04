import { ui } from "@checkfu/ui/layout-styles"
import { ButtonLink } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import type { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Query } from "@effect/ui"
import { Schema } from "effect"
import { ApiError, errorMessage, isSignedOut } from "../api.ts"
import { followsLink } from "./Navigation.ts"

const styles = stylex.create({
	pagination: { display: "flex", gap: space.md },
})

export const CatalogChanged = Query.Tag("dashboard/CatalogChanged")
export const SavedFilesChanged = Query.Tag("dashboard/SavedFilesChanged")

export const CollectionError = Schema.Struct({
	message: Schema.String,
	signedOut: Schema.Boolean,
	unavailable: Schema.Boolean,
})

export const collectionError = (error: unknown): typeof CollectionError.Type => ({
	message: errorMessage(error),
	signedOut: isSignedOut(error),
	unavailable: error instanceof ApiError && error.status === 404,
})

export const routeLink = <M>(h: Html.H<M>, href: string, message: M) =>
	h.a
		.attr("href", href)
		.on("click", (event) => (followsLink(event) ? message : undefined), { preventDefault: true })

export const actionLink = <M>(
	h: Html.H<M>,
	href: string,
	message: M,
	variant: "default" | "outline",
) =>
	ButtonLink(h, href, { size: "sm", variant }).on(
		"click",
		(event) => (followsLink(event) ? message : undefined),
		{ preventDefault: true },
	)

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

export const Plus = <M>(h: Html.H<M>) =>
	h.svg
		.attrs({
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: "currentColor",
			"stroke-width": "2",
			"stroke-linecap": "round",
			"aria-hidden": "true",
			...sx(ui.icon, ui.smallIcon),
		})
		.children(h.path.attr("d", "M5 12h14M12 5v14"))
