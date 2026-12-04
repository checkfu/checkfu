import { Component, Mount } from "@effect/ui"
import type { View } from "@effect/ui"
import { Effect } from "effect"
import { shortId } from "./format.ts"
import type { Html } from "@effect/ui/html"
import { chipStyles } from "./chip-styles.ts"
import type { Tone } from "./chip-styles.ts"
import { headerStyles } from "./header-styles.ts"
import { ui } from "./layout-styles.ts"
import { sx } from "./sx.ts"
import type { Style } from "./sx.ts"
import { tableStyles } from "./table-styles.ts"

export const Chip = <M>(h: Html.H<M>, label: string, tone: Tone = "neutral", live = false) =>
	h.span
		.attrs(sx(chipStyles.root, chipStyles[tone]))
		.children(live ? h.span.attrs(sx(chipStyles.dot)) : null, label)

const CopyIdButton = Component.lazy("CopyIdButton", () =>
	import("./clipboard.ts").then(({ CopyButton }) => CopyButton),
)

const FocusPageTitle = Mount.make("FocusPageTitle", {}, (element: HTMLHeadingElement) =>
	Effect.sync(() => {
		element.focus({ preventScroll: true })
		return Component.noop
	}),
)

export const PageHeader = <
	M,
	A extends View.Children<M> = readonly [],
	B extends View.Children<M> = readonly [],
	D extends View.Children<M> = readonly [],
>(
	h: Html.H<M>,
	options: {
		readonly title: string
		readonly description?: string
		readonly titleStyle?: Style
		readonly accessory?: D
		readonly actions?: A
		readonly breadcrumb?: B
		readonly id?: string
		readonly focus?: boolean
	},
) => {
	const title = h.h1.attrs(sx(headerStyles.title, options.titleStyle))
	return h.header.attrs(sx(headerStyles.header)).children(
		options.breadcrumb === undefined
			? null
			: h.nav.attrs({ "aria-label": "Breadcrumb", ...sx(ui.hint) }).children(options.breadcrumb),
		h.div.attrs(sx(headerStyles.row)).children(
			h.div.attrs(sx(headerStyles.body)).children(
				h.div
					.attrs(sx(headerStyles.titleRow))
					.children(
						(options.focus === true
							? title.attr("tabindex", "-1").onMount(FocusPageTitle())
							: title
						).children(options.title),
						options.accessory,
					),
				options.id === undefined
					? null
					: h.p.attrs({ title: options.id, ...sx(headerStyles.id, ui.codeMuted) }).children(
							shortId(options.id),
							CopyIdButton(h, {
								key: options.id,
								props: { value: options.id, label: "Copy ID" },
							}),
						),
				options.description === undefined
					? null
					: h.p.attrs(sx(ui.hint)).children(options.description),
			),
			options.actions === undefined
				? null
				: h.div.attrs(sx(headerStyles.actions)).children(options.actions),
		),
	)
}

export const DescriptionList = <M, C extends View.Children<M>>(h: Html.H<M>, children: C) =>
	h.dl.attrs(sx(headerStyles.facts, ui.body)).children(children)

export const Description = <M, C extends View.Children<M>>(
	h: Html.H<M>,
	label: string,
	children: C,
) =>
	[
		h.dt.attrs(sx(ui.muted, headerStyles.term)).children(label),
		h.dd.attrs(sx(headerStyles.value)).children(children),
	] as const

interface Column<Row, M> {
	readonly key: string
	readonly heading: string
	readonly cell: (row: Row) => View.Input<M>
	readonly style?: Style
}

export const DataTable = <M, Row>(
	h: Html.H<M>,
	options: {
		readonly rows: ReadonlyArray<Row>
		readonly rowKey: (row: Row) => string
		readonly columns: ReadonlyArray<Column<Row, M>>
		readonly empty: string
		readonly stackOnSmall?: boolean
		readonly label?: string
	},
) => {
	const stacked = options.stackOnSmall === true
	const role = (value: string) => (stacked ? value : undefined)
	return h.div.attrs(sx(tableStyles.viewport)).children(
		h.table
			.attrs({
				role: role("table"),
				"aria-label": options.label,
				...sx(tableStyles.table, stacked && tableStyles.stackedTable),
			})
			.children(
				h.thead
					.attrs({
						role: role("rowgroup"),
						...sx(stacked && tableStyles.stackedHead),
					})
					.children(
						h.tr.attrs({ role: role("row"), ...sx(tableStyles.row) }).children(
							options.columns.map(({ key, heading }) =>
								h.th
									.key(key)
									.attrs({ scope: "col", role: role("columnheader"), ...sx(tableStyles.heading) })
									.children(heading),
							),
						),
					),
				h.tbody
					.attrs({
						role: role("rowgroup"),
						...sx(stacked && tableStyles.stackedBody),
					})
					.children(
						options.rows.length === 0
							? h.tr
									.attrs({ role: role("row"), ...sx(stacked && tableStyles.stackedRow) })
									.children(
										h.td
											.attrs({
												role: role("cell"),
												colspan: String(options.columns.length),
												...sx(
													tableStyles.cell,
													tableStyles.empty,
													stacked && tableStyles.stackedEmpty,
												),
											})
											.children(options.empty),
									)
							: options.rows.map((row) =>
									h.tr
										.key(options.rowKey(row))
										.attrs({
											role: role("row"),
											...sx(
												tableStyles.row,
												tableStyles.bodyRow,
												stacked && tableStyles.stackedRow,
											),
										})
										.children(
											options.columns.map(({ key, cell, style }) =>
												h.td
													.key(key)
													.attrs({
														role: role("cell"),
														...sx(tableStyles.cell, stacked && tableStyles.stackedCell, style),
													})
													.children(cell(row)),
											),
										),
								),
					),
			),
	)
}
