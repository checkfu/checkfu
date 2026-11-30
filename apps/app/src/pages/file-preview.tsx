import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { useQuery } from "@tanstack/react-query"
import type * as React from "react"
import { errorMessage } from "../api.ts"
import { loadFilePreview } from "../file-preview.ts"
import type { PreviewFile } from "../file-preview.ts"

const styles = stylex.create({
	stack: {
		minWidth: "0",
		display: "flex",
		flexDirection: "column",
		rowGap: space.md,
		borderTopStyle: "solid",
		borderTopWidth: 1,
		borderTopColor: color.border,
		padding: space.lg,
	},
	image: {
		alignSelf: "flex-start",
		maxHeight: "24rem",
		maxWidth: "100%",
		objectFit: "contain",
	},
	preview: {
		maxHeight: "24rem",
		overflow: "auto",
		whiteSpace: "pre-wrap",
		overflowWrap: "break-word",
		borderRadius: radius.xs,
		backgroundColor: `color-mix(in oklab, ${color.muted} 30%, transparent)`,
		padding: space.lg,
		fontSize: font.xs,
		lineHeight: "1rem",
	},
})

export function FilePreview({
	file,
}: {
	readonly file: PreviewFile & { readonly filename: string }
}): React.JSX.Element {
	const preview = useQuery({
		queryKey: ["file-preview", file.id],
		queryFn: ({ signal }) => loadFilePreview(file, signal),
		retry: false,
		gcTime: 0,
	})
	const data = preview.data
	return (
		<div aria-label={`Preview of ${file.filename}`} {...stylex.props(styles.stack)}>
			{preview.isPending ? <p role="status">Loading preview…</p> : null}
			{preview.error === null ? null : (
				<Callout tone="error">
					{errorMessage(preview.error)}{" "}
					<Button size="sm" variant="ghost" onClick={() => void preview.refetch()}>
						Retry preview
					</Button>
				</Callout>
			)}
			{data?.kind === "image" ? (
				<img src={data.source} alt={file.filename} {...stylex.props(styles.image)} />
			) : null}
			{data?.kind === "text" ? (
				<>
					<pre {...stylex.props(styles.preview)}>
						<code>{data.text}</code>
					</pre>
					{data.truncated ? (
						<p {...stylex.props(ui.caption)}>
							Showing the first 64 KiB. Download the file for the complete contents.
						</p>
					) : null}
				</>
			) : null}
		</div>
	)
}
