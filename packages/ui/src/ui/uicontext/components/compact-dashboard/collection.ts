import { Component } from "effect/ui"
import type { View } from "effect/ui"
import { shortId } from "./format.ts"
import type { Html } from "effect/ui/html"
import { chipStyles } from "./chip-styles.ts"
import type { Tone } from "./chip-styles.ts"
import { headerStyles } from "./header-styles.ts"
import { ui } from "./layout-styles.ts"
import { PageHeader as PlainHeader } from "./page-header.ts"
import type { PageHeaderOptions } from "./page-header.ts"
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
		/** Rows that are on their way: this many rows of bars, in the table's own cells, in place of `rows`. */
		readonly pending?: number
		readonly stackOnSmall?: boolean
		readonly label?: string
		readonly rowDetail?: (
			row: Row,
		) => { readonly content: View.Input<M>; readonly hidden: boolean } | undefined
	},
) => {
	const stacked = options.stackOnSmall === true
	const role = <Role extends string>(value: Role) => (stacked ? value : undefined)
	return h.div.attrs(sx(tableStyles.viewport)).children(
		h.table
			.attrs({
				role: role("table"),
				"aria-label": options.label,
				"aria-busy": options.pending === undefined ? undefined : "true",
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
						options.pending !== undefined
							? Array.from({ length: options.pending }, (_, row) =>
									h.tr
										.key(`pending-${row}`)
										.attrs({
											role: role("row"),
											"aria-hidden": "true",
											...sx(
												tableStyles.row,
												tableStyles.bodyRow,
												stacked && tableStyles.stackedRow,
											),
										})
										.children(
											options.columns.map(({ key, style }) =>
												h.td
													.key(key)
													.attrs({
														role: role("cell"),
														...sx(tableStyles.cell, stacked && tableStyles.stackedCell, style),
													})
													.children(h.span.attrs(sx(tableStyles.pending))),
											),
										),
								)
							: options.rows.length === 0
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
								: options.rows.flatMap((row) => {
										const key = options.rowKey(row)
										const detail = options.rowDetail?.(row)
										const summary = h.tr
											.key(key)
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
											)
										return detail === undefined
											? [summary]
											: [
													summary,
													h.tr
														.key(`detail-${key}`)
														.attrs({
															role: role("row"),
															hidden: detail.hidden ? "" : undefined,
															...sx(
																tableStyles.row,
																stacked && tableStyles.stackedRow,
																detail.hidden && tableStyles.hiddenRow,
															),
														})
														.children(
															h.td
																.attrs({
																	role: role("cell"),
																	colspan: String(options.columns.length),
																	...sx(
																		tableStyles.cell,
																		tableStyles.detail,
																		stacked && tableStyles.stackedEmpty,
																	),
																})
																.children(detail.content),
														),
												]
									}),
					),
			),
	)
}
