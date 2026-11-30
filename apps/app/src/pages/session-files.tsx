import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Button, buttonProps } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { useMountEffect } from "@checkfu/ui/use-mount-effect"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { DownloadIcon } from "lucide-react"
import { lazy, Suspense, useRef, useState } from "react"
import type * as React from "react"
import { isSignedOut } from "../api.ts"
import { previewKind } from "../file-preview.ts"
import type { JsonSessionOutputs } from "../api.ts"
import { sessionOutputsQuery } from "../queries.ts"
import { useAction } from "../use-action.ts"

const styles = stylex.create({
	file: {
		borderBottomWidth: { default: 1, ":last-child": 0 },
		borderBottomStyle: "solid",
		borderBottomColor: color.border,
	},
	list: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.xs,
		fontSize: font.sm,
		lineHeight: "1.25rem",
		color: color.mutedText,
	},
	filename: {
		wordBreak: "break-all",
		fontFamily: font.mono,
		fontSize: font.xs,
		lineHeight: "1rem",
	},
	section: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.md,
	},
	toolbar: {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
		gap: space.md,
	},
	row: {
		display: "flex",
		gap: space.md,
	},
	outputFileRow: {
		display: "flex",
		flexWrap: "wrap",
		alignItems: "center",
		justifyContent: "space-between",
		gap: space.lg,
		paddingInline: space.lg,
		paddingBlock: space.md,
	},
	paragraph: {
		wordBreak: "break-all",
		fontSize: font.sm,
		lineHeight: "1.25rem",
		fontWeight: 500,
	},
	description: {
		wordBreak: "break-all",
		fontSize: font.xs,
		lineHeight: "1rem",
		color: color.mutedText,
	},
	fileActions: {
		display: "flex",
		flexShrink: 0,
		alignItems: "center",
		gap: space.md,
	},
	outputFiles: {
		borderRadius: radius.md,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
	},
})

const RECHECK_DELAYS = [400, 800, 1600, 3200, 5000, 10_000, 15_000, 20_000] as const

const FilePreview = lazy(async () => ({
	default: (await import("./file-preview.tsx")).FilePreview,
}))
const OutputHistory = lazy(async () => ({
	default: (await import("./output-history.tsx")).OutputHistory,
}))

function CaptureRecheck({
	sessionId,
	turn,
}: {
	readonly sessionId: string
	readonly turn: number
}) {
	const client = useQueryClient()
	const [stopped, setStopped] = useState(false)
	useMountEffect(() => {
		const query = sessionOutputsQuery(sessionId)
		let active = true
		let attempts = 0
		let timer: ReturnType<typeof setTimeout> | undefined
		const schedule = () => {
			const delay = RECHECK_DELAYS[attempts]
			if (delay !== undefined) {
				timer = setTimeout(() => void recheck(), delay)
			} else {
				setStopped(true)
			}
		}
		const recheck = async () => {
			const current = client.getQueryData(query.queryKey)
			if (!active || current === undefined || current.turn >= turn) {
				return
			}
			attempts += 1
			try {
				const next = await client.fetchQuery({ ...query, staleTime: 0 })
				if (active && next.turn < turn) {
					schedule()
				}
			} catch (error) {
				if (active) {
					if (isSignedOut(error)) {
						setStopped(true)
					} else {
						schedule()
					}
				}
			}
		}
		schedule()
		return () => {
			active = false
			clearTimeout(timer)
		}
	})
	return (
		<p role="status" {...stylex.props(ui.hint)}>
			{stopped
				? `Automatic checks stopped. Check again for files from turn ${turn}.`
				: `Waiting for files from turn ${turn}…`}
		</p>
	)
}

type SavedFile = JsonSessionOutputs["files"][number]

function startDownload(href: string): void {
	const link = document.createElement("a")
	link.href = href
	link.download = ""
	document.body.append(link)
	link.click()
	link.remove()
}

function CaptureSummary({ outputs }: { readonly outputs: JsonSessionOutputs }): React.JSX.Element {
	if (outputs.status === "none") {
		return <p {...stylex.props(ui.hint)}>No files saved yet.</p>
	}
	return (
		<>
			<p {...stylex.props(ui.hint)}>
				{outputs.status === "saved" ? "Saved" : "Capture skipped"} in turn {outputs.turn}
				{outputs.recorded_at === null ? null : (
					<>
						{" · "}
						<time dateTime={outputs.recorded_at}>
							{new Date(outputs.recorded_at).toLocaleString()}
						</time>
					</>
				)}
			</p>
			{outputs.status === "skipped" && outputs.reason !== null ? (
				<p {...stylex.props(ui.body)}>{outputs.reason}</p>
			) : null}
			{outputs.files.length === 0 ? (
				<p {...stylex.props(ui.hint)}>No saved files are available.</p>
			) : null}
			{outputs.skipped.length === 0 ? null : (
				<ul {...stylex.props(styles.list)} aria-label="Skipped files">
					{outputs.skipped.map(({ path, reason }) => (
						<li key={path}>
							<span {...stylex.props(styles.filename)}>{path}</span>
							{" · "}
							{reason}
						</li>
					))}
				</ul>
			)}
		</>
	)
}

export function SessionFiles({
	sessionId,
	turn,
	recovery,
}: {
	readonly sessionId: string
	readonly turn: number
	readonly recovery: number
}): React.JSX.Element {
	const query = sessionOutputsQuery(sessionId)
	const output = useQuery(query)
	const [showHistory, setShowHistory] = useState(false)
	const outputs = output.data
	const lagging = outputs !== undefined && outputs.turn < turn
	return (
		<section aria-label="Files" {...stylex.props(styles.section)}>
			<div {...stylex.props(styles.toolbar)}>
				<h2 {...stylex.props(ui.label)}>Files</h2>
				<div {...stylex.props(styles.row)}>
					<Button
						variant="ghost"
						size="sm"
						aria-expanded={showHistory}
						onClick={() => setShowHistory(!showHistory)}
					>
						{showHistory ? "Hide output history" : "Output history"}
					</Button>
					{lagging || output.isError ? (
						<Button
							variant="ghost"
							size="sm"
							disabled={output.isFetching}
							onClick={() => void output.refetch()}
						>
							{output.isError ? "Retry files" : "Refresh files"}
						</Button>
					) : null}
				</div>
			</div>
			{output.isPending ? (
				<p role="status" {...stylex.props(ui.hint)}>
					Loading saved files…
				</p>
			) : null}
			{output.isError ? (
				<Callout tone="error">
					{isSignedOut(output.error)
						? "Sign in again to see saved files."
						: "Could not load saved files."}
				</Callout>
			) : null}
			{lagging ? (
				<CaptureRecheck key={`${turn}:${recovery}`} sessionId={sessionId} turn={turn} />
			) : null}
			{outputs === undefined || (lagging && outputs.status === "none") ? null : (
				<CaptureSummary outputs={outputs} />
			)}
			{outputs !== undefined ? (
				<>
					{outputs.status === "skipped" && outputs.files.length > 0 ? (
						<p {...stylex.props(ui.label)}>Previously saved files</p>
					) : null}
					<OutputFileList sessionId={sessionId} files={outputs.files} />
				</>
			) : null}
			{showHistory ? (
				<Suspense fallback={<p role="status">Loading output history…</p>}>
					<OutputHistory sessionId={sessionId} />
				</Suspense>
			) : null}
		</section>
	)
}

export function OutputFileList({
	sessionId,
	files,
}: {
	readonly sessionId: string
	readonly files: ReadonlyArray<SavedFile>
}): React.JSX.Element {
	const client = useQueryClient()
	const [previewId, setPreviewId] = useState<string>()
	const activeDownload = useRef<AbortController>(null)
	useMountEffect(() => () => activeDownload.current?.abort())
	const download = useAction(async (file: SavedFile, signal: AbortSignal) => {
		if (signal.aborted) {
			return
		}
		const url = `/v1/files/${encodeURIComponent(file.id)}/content`
		const response = await fetch(url, { method: "HEAD", signal }).catch(() => null)
		if (signal.aborted) {
			return
		}
		if (response?.status === 401) {
			throw new Error("Sign in again to download saved files.")
		}
		if (response?.status === 404) {
			void client.invalidateQueries({ queryKey: sessionOutputsQuery(sessionId).queryKey })
			void client.invalidateQueries({ queryKey: ["sessions", "output-history", sessionId] })
			throw new Error(`${file.filename} is no longer available.`)
		}
		if (response?.ok !== true) {
			throw new Error(`Could not check ${file.filename}. Try downloading it again.`)
		}
		startDownload(url)
	})
	const chooseDownload = (file: SavedFile) => {
		const controller = new AbortController()
		activeDownload.current?.abort()
		activeDownload.current = controller
		download.run(file, controller.signal)
	}
	return (
		<>
			<ul hidden={files.length === 0} {...stylex.props(styles.outputFiles)}>
				{files.map((file) => (
					<li key={file.id} {...stylex.props(styles.file)}>
						<div {...stylex.props(styles.outputFileRow)}>
							<div {...stylex.props(ui.shrinkable)}>
								<p {...stylex.props(styles.paragraph)}>{file.filename}</p>
								<p {...stylex.props(styles.description)}>
									{file.size.toLocaleString()} B
									{file.origin.type === "session"
										? ` · Turn ${file.origin.turn} · ${file.origin.path}`
										: ""}
								</p>
							</div>
							<div {...stylex.props(styles.fileActions)}>
								{previewKind(file) === undefined ? null : (
									<Button
										size="sm"
										variant="ghost"
										aria-label={`Preview ${file.filename}`}
										aria-expanded={previewId === file.id}
										onClick={() => setPreviewId(previewId === file.id ? undefined : file.id)}
									>
										{previewId === file.id ? "Hide preview" : "Preview"}
									</Button>
								)}
								<Link
									{...buttonProps({ size: "sm", variant: "outline" })}
									to="/sessions/new"
									search={{ file: file.id }}
									aria-label={`Use in new session: ${file.filename}`}
								>
									Use in new session
								</Link>
								<Button
									aria-label={`Download ${file.filename}`}
									variant="outline"
									size="icon-sm"
									disabled={download.pending}
									onClick={() => chooseDownload(file)}
								>
									<DownloadIcon {...stylex.props(ui.icon)} />
								</Button>
							</div>
						</div>
						{previewId === file.id ? (
							<Suspense fallback={<p role="status">Loading preview…</p>}>
								<FilePreview key={file.id} file={file} />
							</Suspense>
						) : null}
					</li>
				))}
			</ul>
			{download.error === undefined ? null : <Callout tone="error">{download.error}</Callout>}
		</>
	)
}
