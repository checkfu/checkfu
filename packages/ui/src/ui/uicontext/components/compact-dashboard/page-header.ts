import { Component, Mount } from "effect/ui"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Effect } from "effect"
import { headerStyles } from "./header-styles.ts"
import { ui } from "./layout-styles.ts"
import { sx } from "./sx.ts"
import type { Style } from "./sx.ts"

export interface PageHeaderOptions<A, B, D> {
	readonly title: string
	readonly description?: string
	readonly titleStyle?: Style
	readonly accessory?: D
	readonly actions?: A
	readonly breadcrumb?: B
	readonly focus?: boolean
}

const FocusPageTitle = Mount.make("FocusPageTitle", {}, (element: HTMLHeadingElement) =>
	Effect.sync(() => {
		element.focus({ preventScroll: true })
		return Component.noop
	}),
)

// The items with " / " between them, so no page has to put it in. The separator needs nothing, so the
// list needs what the items need.
const withSeparators = <M, B extends View.Children<M>>(
	h: Html.H<M>,
	items: B,
): View.Children<M, View.Requirements<B>> =>
	items
		.filter((item) => item !== null && item !== undefined && item !== false)
		.flatMap((item, index) =>
			index === 0 ? [item] : [h.span.attr("aria-hidden", "true").children(" / "), item],
		)

// Compose a header without pulling in collections or clipboard behavior.
export const PageHeader = <
	M,
	A extends View.Children<M> = readonly [],
	B extends View.Children<M> = readonly [],
	D extends View.Children<M> = readonly [],
>(
	h: Html.H<M>,
	options: PageHeaderOptions<A, B, D> & { readonly details?: View.Content<M> | undefined },
) => {
	const title = h.h1.attrs(sx(headerStyles.title, options.titleStyle))
	return h.header
		.attrs(sx(headerStyles.header))
		.children(
			options.breadcrumb === undefined
				? null
				: h.nav
						.attrs({ "aria-label": "Breadcrumb", ...sx(ui.hint) })
						.children(withSeparators(h, options.breadcrumb)),
			h.div
				.attrs(sx(headerStyles.row))
				.children(
					h.div
						.attrs(sx(headerStyles.body))
						.children(
							h.div
								.attrs(sx(headerStyles.titleRow))
								.children(
									(options.focus === true
										? title.attr("tabindex", "-1").onMount(FocusPageTitle())
										: title
									).children(options.title),
									options.accessory,
								),
						),
					options.actions === undefined
						? null
						: h.div.attrs(sx(headerStyles.actions)).children(options.actions),
				),
			options.details,
			options.description === undefined
				? null
				: h.p.attrs(sx(ui.hint, ui.breakAnywhere)).children(options.description),
		)
}
