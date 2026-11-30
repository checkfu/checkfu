import * as stylex from "@stylexjs/stylex"
import type * as React from "react"
import type { Style } from "./ui/uicontext/components/compact-dashboard/sx.ts"
import { tableStyles } from "./ui/uicontext/components/compact-dashboard/table-styles.ts"

type Styled = { readonly xstyle?: Style | undefined }

export function Table({ xstyle, ...props }: React.ComponentProps<"table"> & Styled) {
	return (
		<div {...stylex.props(tableStyles.viewport)}>
			<table {...stylex.props(tableStyles.table, xstyle)} {...props} />
		</div>
	)
}

export function TableHeader(props: React.ComponentProps<"thead">) {
	return <thead {...props} />
}

export function TableBody(props: React.ComponentProps<"tbody">) {
	return <tbody {...props} />
}

export function TableRow({ xstyle, ...props }: React.ComponentProps<"tr"> & Styled) {
	return <tr {...stylex.props(tableStyles.row, xstyle)} {...props} />
}

export function TableHead({ xstyle, ...props }: React.ComponentProps<"th"> & Styled) {
	return <th scope="col" {...stylex.props(tableStyles.heading, xstyle)} {...props} />
}

export function TableCell({ xstyle, ...props }: React.ComponentProps<"td"> & Styled) {
	return <td {...stylex.props(tableStyles.cell, xstyle)} {...props} />
}

export interface Column<Row> {
	readonly key: string
	readonly header: React.ReactNode
	readonly cell: (row: Row) => React.ReactNode
	readonly xstyle?: Style
}

export function DataTable<Row>({
	rows,
	rowKey,
	columns,
	empty,
	loading = false,
}: {
	readonly rows: ReadonlyArray<Row>
	readonly rowKey: (row: Row) => string
	readonly columns: ReadonlyArray<Column<Row>>
	readonly empty?: React.ReactNode
	readonly loading?: boolean
}): React.JSX.Element {
	return (
		<Table aria-busy={loading || undefined}>
			<TableHeader>
				<TableRow xstyle={tableStyles.staticRow}>
					{columns.map((column) => (
						<TableHead key={column.key}>{column.header}</TableHead>
					))}
				</TableRow>
			</TableHeader>
			<TableBody>
				{rows.map((row) => (
					<TableRow key={rowKey(row)} xstyle={tableStyles.bodyRow}>
						{columns.map((column) => (
							<TableCell key={column.key} xstyle={column.xstyle}>
								{column.cell(row)}
							</TableCell>
						))}
					</TableRow>
				))}
				{rows.length === 0 && !loading && empty !== undefined ? (
					<TableRow xstyle={tableStyles.staticRow}>
						<TableCell colSpan={columns.length} xstyle={tableStyles.empty}>
							{empty}
						</TableCell>
					</TableRow>
				) : null}
			</TableBody>
		</Table>
	)
}
