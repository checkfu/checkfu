import type * as React from "react"
import { CopyButton } from "./copy-button.tsx"
import * as stylex from "@stylexjs/stylex"
import { headerStyles } from "./ui/uicontext/components/compact-dashboard/header-styles.ts"
import { ui } from "./ui/uicontext/components/compact-dashboard/layout-styles.ts"
import type { Style } from "./ui/uicontext/components/compact-dashboard/sx.ts"
import { shortId } from "./ui/uicontext/components/compact-dashboard/format.ts"

export function PageHeader({
	title,
	description,
	breadcrumb,
	id,
	accessory,
	actions,
	xstyle,
}: {
	readonly title: React.ReactNode
	readonly description?: React.ReactNode
	readonly breadcrumb?: React.ReactNode
	readonly id?: string
	readonly accessory?: React.ReactNode
	readonly actions?: React.ReactNode
	readonly xstyle?: Style
}): React.JSX.Element {
	return (
		<header {...stylex.props(headerStyles.header, xstyle)}>
			{breadcrumb === undefined ? null : (
				<nav aria-label="Breadcrumb" {...stylex.props(ui.hint)}>
					{breadcrumb}
				</nav>
			)}
			<div {...stylex.props(headerStyles.row)}>
				<div {...stylex.props(headerStyles.body)}>
					<div {...stylex.props(headerStyles.titleRow)}>
						<h1 {...stylex.props(headerStyles.title)}>{title}</h1>
						{accessory}
					</div>
					{id === undefined ? null : (
						<p {...stylex.props(headerStyles.id, ui.codeMuted)} title={id}>
							{shortId(id)}
							<CopyButton value={id} label="Copy ID" />
						</p>
					)}
					{description === undefined ? null : <p {...stylex.props(ui.hint)}>{description}</p>}
				</div>
				{actions === undefined ? null : (
					<div {...stylex.props(headerStyles.actions)}>{actions}</div>
				)}
			</div>
		</header>
	)
}

export function DescriptionList({
	children,
}: {
	readonly children: React.ReactNode
}): React.JSX.Element {
	return <dl {...stylex.props(headerStyles.facts, ui.body)}>{children}</dl>
}

export function Description({
	label,
	children,
}: {
	readonly label: React.ReactNode
	readonly children: React.ReactNode
}): React.JSX.Element {
	return (
		<>
			<dt {...stylex.props(ui.muted)}>{label}</dt>
			<dd {...stylex.props(headerStyles.value)}>{children}</dd>
		</>
	)
}
