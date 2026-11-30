import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { useInfiniteQuery } from "@tanstack/react-query"
import type * as React from "react"
import { checkfu, errorMessage } from "../api.ts"
import { OutputFileList } from "./session-files.tsx"

const styles = stylex.create({
	section: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.lg,
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		padding: space.lg,
	},
	toolbar: {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
		gap: space.md,
	},
	capture: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.md,
	},
})

export function OutputHistory({ sessionId }: { readonly sessionId: string }): React.JSX.Element {
	const history = useInfiniteQuery({
		queryKey: ["sessions", "output-history", sessionId],
		queryFn: ({ pageParam, signal }) =>
			checkfu.sessions.outputHistory(sessionId, pageParam, signal),
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (page, _pages, _param, seen) =>
			page.next_page === null || seen.includes(page.next_page) ? undefined : page.next_page,
		retry: false,
	})
	const captures = history.data?.pages.flatMap((page) => page.data) ?? []
	const next = history.data?.pages.at(-1)?.next_page
	const cursorBlocked =
		next !== undefined && next !== null && history.data?.pageParams.includes(next)
	return (
		<section aria-label="Output history" {...stylex.props(styles.section)}>
			<div {...stylex.props(styles.toolbar)}>
				<h3 {...stylex.props(ui.label)}>Output history</h3>
				<Button
					size="sm"
					variant="ghost"
					disabled={history.isFetching}
					onClick={() => void history.refetch()}
				>
					Refresh history
				</Button>
			</div>
			{history.isPending ? <p role="status">Loading output history…</p> : null}
			{history.error === null ? null : (
				<Callout tone="error">{errorMessage(history.error)}</Callout>
			)}
			{cursorBlocked ? (
				<Callout tone="error">The history repeated a page. Refresh history to try again.</Callout>
			) : null}
			{!history.isPending && history.error === null && captures.length === 0 ? (
				<p>No output captures yet.</p>
			) : null}
			{captures.map((capture) => (
				<section
					key={capture.turn}
					aria-label={`Output capture from turn ${capture.turn}`}
					{...stylex.props(styles.capture)}
				>
					<p {...stylex.props(ui.label)}>
						Turn {capture.turn} · {capture.status === "saved" ? "Saved" : "Capture skipped"}
						{" · "}
						<time dateTime={capture.recorded_at}>
							{new Date(capture.recorded_at).toLocaleString()}
						</time>
					</p>
					{capture.reason === null ? null : <p {...stylex.props(ui.body)}>{capture.reason}</p>}
					{capture.files.length === 0 ? (
						<p {...stylex.props(ui.hint)}>No saved files are available for this capture.</p>
					) : (
						<OutputFileList sessionId={sessionId} files={capture.files} />
					)}
					{capture.skipped.length === 0 ? null : (
						<ul {...stylex.props(ui.hint)} aria-label={`Skipped files from turn ${capture.turn}`}>
							{capture.skipped.map((file) => (
								<li key={file.path}>
									{file.path} · {file.reason}
								</li>
							))}
						</ul>
					)}
				</section>
			))}
			{history.hasNextPage ? (
				<Button
					size="sm"
					variant="outline"
					disabled={history.isFetching}
					onClick={() => void history.fetchNextPage()}
				>
					Older captures
				</Button>
			) : null}
		</section>
	)
}
