import { PageHeader } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import * as stylex from "@stylexjs/stylex"
import type { Html } from "effect/ui/html"
import { space } from "@checkfu/ui/tokens.stylex"
import type { CollectionError } from "./Collection.ts"
import { routeLink } from "./Collection.ts"

const styles = stylex.create({
	root: { display: "flex", flexDirection: "column", rowGap: space.lg },
})

export const loadFailure = <M>(
	h: Html.H<M>,
	options: {
		readonly resource: string
		readonly error: typeof CollectionError.Type
		readonly list: { readonly href: string; readonly label: string; readonly open: M }
		readonly retry: M
	},
) => {
	const { resource, error, list, retry } = options
	return h.div.attrs(sx(styles.root)).children(
		PageHeader(h, {
			title: error.unavailable
				? `${resource} not found`
				: `Could not open ${resource.toLowerCase()}`,
			breadcrumb: [
				routeLink(h, list.href, list.open).attrs(sx(ui.underlined)).children(list.label),
			],
			focus: true,
		}),
		Callout(h, "error", [
			error.message,
			...(error.unavailable
				? []
				: [
						" ",
						Button(h, { size: "sm", variant: "outline" }).on("click", retry).children("Try again"),
					]),
		]),
	)
}
