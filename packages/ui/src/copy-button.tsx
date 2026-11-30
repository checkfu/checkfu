import * as stylex from "@stylexjs/stylex"
import { ui } from "./ui/uicontext/components/compact-dashboard/layout-styles.ts"
import { copyStyles } from "./ui/uicontext/components/compact-dashboard/copy-styles.ts"
import { CheckIcon, CopyIcon } from "lucide-react"
import { useLayoutEffect, useRef, useState } from "react"
import type * as React from "react"
import { Button } from "./button.tsx"

export function CopyButton({
	value,
	label = "Copy",
}: {
	readonly value: string
	readonly label?: string
}): React.JSX.Element {
	const [result, setResult] = useState<{ value: string; feedback: "copied" | "failed" }>()
	const feedback = result?.value === value ? result.feedback : undefined
	if (result !== undefined && result.value !== value) {
		setResult(undefined)
	}
	const latest = useRef(0)
	const reset = useRef<ReturnType<typeof setTimeout>>(undefined)
	useLayoutEffect(
		() => () => {
			latest.current += 1
			clearTimeout(reset.current)
		},
		[value],
	)
	const copy = async () => {
		const attempt = ++latest.current
		clearTimeout(reset.current)
		setResult(undefined)
		let feedback: "copied" | "failed"
		try {
			await navigator.clipboard.writeText(value)
			feedback = "copied"
		} catch {
			feedback = "failed"
		}
		if (attempt === latest.current) {
			setResult({ value, feedback })
			reset.current = setTimeout(() => setResult(undefined), feedback === "copied" ? 1500 : 5000)
		}
	}
	return (
		<>
			<Button
				variant="ghost"
				size="icon-xs"
				xstyle={ui.muted}
				aria-label={feedback === "copied" ? "Copied" : label}
				onClick={() => {
					void copy()
				}}
			>
				{feedback === "copied" ? (
					<CheckIcon {...stylex.props(ui.icon, ui.compactIcon)} />
				) : (
					<CopyIcon {...stylex.props(ui.icon, ui.compactIcon)} />
				)}
			</Button>
			<span
				role="status"
				{...stylex.props(feedback === "failed" ? [copyStyles.toast, ui.body] : ui.visuallyHidden)}
			>
				{feedback === "failed"
					? "Could not copy. Select and copy the text manually."
					: feedback === "copied"
						? "Copied"
						: ""}
			</span>
		</>
	)
}
