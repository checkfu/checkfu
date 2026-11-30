import * as stylex from "@stylexjs/stylex"
import { space } from "@checkfu/ui/tokens.stylex"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { useMountEffect } from "@checkfu/ui/use-mount-effect"
import { useId, useRef } from "react"
import type * as React from "react"

const styles = stylex.create({
	stack: {
		maxWidth: "42rem",
		display: "flex",
		flexDirection: "column",
		rowGap: space.md,
	},
	row: {
		display: "flex",
		gap: space.md,
	},
})

export function Confirm({
	label,
	pending,
	onConfirm,
	onCancel,
	children,
}: {
	readonly label: string
	readonly pending: boolean
	readonly onConfirm: () => void
	readonly onCancel: () => void
	readonly children: React.ReactNode
}): React.JSX.Element {
	const description = useId()
	const cancel = useRef<HTMLButtonElement>(null)
	useMountEffect(() => {
		cancel.current?.focus()
	})

	return (
		<Callout xstyle={styles.stack} role="group" aria-labelledby={description}>
			<p id={description}>{children}</p>
			<div {...stylex.props(styles.row)}>
				<Button
					variant="destructive"
					size="sm"
					disabled={pending}
					aria-describedby={description}
					onClick={onConfirm}
				>
					{label}
				</Button>
				<Button
					ref={cancel}
					variant="ghost"
					size="sm"
					disabled={pending}
					aria-describedby={description}
					onClick={onCancel}
				>
					Cancel
				</Button>
			</div>
		</Callout>
	)
}
