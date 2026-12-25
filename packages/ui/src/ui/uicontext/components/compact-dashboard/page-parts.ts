import { Component } from "effect/ui"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { chipStyles } from "./chip-styles.ts"
import type { Tone } from "./chip-styles.ts"
import { headerStyles } from "./header-styles.ts"
import { ui } from "./layout-styles.ts"
import { PageHeader as PlainHeader } from "./page-header.ts"
import type { PageHeaderOptions } from "./page-header.ts"
import { shortId } from "./short-id.ts"
import { sx } from "./sx.ts"

export const Chip = <M>(h: Html.H<M>, label: string, tone: Tone = "neutral", live = false) =>
	h.span
		.attrs(sx(chipStyles.root, chipStyles[tone]))
		.children(live ? h.span.attrs(sx(chipStyles.dot)) : null, label)

const CopyIdButton = Component.lazy("CopyIdButton", () =>
	import("./clipboard.ts").then(({ CopyButton }) => CopyButton),
)

export const PageHeader = <
	M,
	A extends View.Children<M> = readonly [],
	B extends View.Children<M> = readonly [],
	D extends View.Children<M> = readonly [],
>(
	h: Html.H<M>,
	options: PageHeaderOptions<A, B, D> & { readonly id?: string },
) => {
	const { id, ...header } = options
	return PlainHeader(h, {
		...header,
		details:
			id === undefined
				? undefined
				: h.p.attrs({ title: id, ...sx(headerStyles.id, ui.codeMuted) }).children(
						shortId(id),
						CopyIdButton(h, {
							key: id,
							props: { value: id, label: "Copy ID" },
						}),
					),
	})
}
