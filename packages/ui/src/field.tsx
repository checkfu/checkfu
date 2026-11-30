import { cloneElement, useId } from "react"
import type * as React from "react"
import * as stylex from "@stylexjs/stylex"
import { controlStyles } from "./ui/uicontext/components/compact-dashboard/control-styles.ts"
import { ui } from "./ui/uicontext/components/compact-dashboard/layout-styles.ts"
import type { Style } from "./ui/uicontext/components/compact-dashboard/sx.ts"

type Control = React.ReactElement<{ id?: string; "aria-describedby"?: string }>

export function Field({
	label,
	description,
	error,
	xstyle,
	children,
}: {
	readonly label: React.ReactNode
	readonly description?: React.ReactNode
	readonly error?: React.ReactNode
	readonly xstyle?: Style
	readonly children: Control
}): React.JSX.Element {
	const generated = useId()
	const id = children.props.id ?? generated
	const descriptionId = `${id}-description`
	const errorId = `${id}-error`
	const describedBy = [
		children.props["aria-describedby"],
		description === undefined ? undefined : descriptionId,
		error === undefined ? undefined : errorId,
	]
		.filter((part) => part !== undefined)
		.join(" ")
	return (
		<div {...stylex.props(controlStyles.field, xstyle)}>
			<label htmlFor={id} {...stylex.props(ui.label)}>
				{label}
			</label>
			{cloneElement(children, {
				id,
				...(describedBy === "" ? {} : { "aria-describedby": describedBy }),
			})}
			{description === undefined ? null : (
				<p id={descriptionId} {...stylex.props(ui.controlHint)}>
					{description}
				</p>
			)}
			{error === undefined ? null : (
				<p id={errorId} role="alert" {...stylex.props(ui.controlError)}>
					{error}
				</p>
			)}
		</div>
	)
}
