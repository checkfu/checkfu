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
				className="text-muted-foreground"
				aria-label={feedback === "copied" ? "Copied" : label}
				onClick={() => {
					void copy()
				}}
			>
				{feedback === "copied" ? <CheckIcon /> : <CopyIcon />}
			</Button>
			<span
				role="status"
				className={
					feedback === "failed"
						? "pointer-events-none fixed right-4 bottom-4 left-4 z-50 w-fit max-w-[calc(100%-2rem)] rounded-md border bg-popover px-3 py-2 font-sans text-sm text-popover-foreground shadow-sm sm:left-auto"
						: "sr-only"
				}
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
