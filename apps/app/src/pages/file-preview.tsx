import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { useQuery } from "@tanstack/react-query"
import type * as React from "react"
import { errorMessage } from "../api.ts"
import { loadFilePreview } from "../file-preview.ts"
import type { PreviewFile } from "../file-preview.ts"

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
		<div aria-label={`Preview of ${file.filename}`} className="min-w-0 space-y-2 border-t p-3">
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
				<img src={data.source} alt={file.filename} className="max-h-96 max-w-full object-contain" />
			) : null}
			{data?.kind === "text" ? (
				<>
					<pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/30 p-3 text-xs">
						<code>{data.text}</code>
					</pre>
					{data.truncated ? (
						<p className="text-xs text-muted-foreground">
							Showing the first 64 KiB. Download the file for the complete contents.
						</p>
					) : null}
				</>
			) : null}
		</div>
	)
}
