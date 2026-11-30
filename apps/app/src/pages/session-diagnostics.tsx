import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { harnessLabel } from "../harness-labels.ts"
import { SessionRuntimeControl } from "./session-runtime-settings.tsx"
import type { JsonSession, JsonSessionEvent } from "@checkfu/sdk/client"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { Select } from "@checkfu/ui/input"
import { Description, DescriptionList } from "@checkfu/ui/page-header"
import { useQuery } from "@tanstack/react-query"
import { useState } from "react"
import type * as React from "react"
import { errorMessage } from "../api.ts"
import { downloadSessionTrace, loadSessionTrace } from "../session-diagnostics.ts"
import { recordedEventsPage } from "../session-recorded-events.ts"
import { modelRequestsOf } from "../session-timing.ts"

const styles = stylex.create({
	requestDivider: {
		borderBottomWidth: { default: 1, ":last-child": 0 },
		borderBottomStyle: "solid",
		borderBottomColor: color.border,
	},
	section: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.xl,
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		padding: space.xl,
	},
	toolbar: {
		display: "flex",
		flexWrap: "wrap",
		alignItems: "center",
		justifyContent: "space-between",
		gap: space.md,
	},
	row: {
		display: "flex",
		gap: space.md,
	},
	list: {
		borderRadius: radius.md,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
	},
	item: {
		display: "flex",
		flexWrap: "wrap",
		alignItems: "center",
		justifyContent: "space-between",
		gap: space.md,
		padding: space.lg,
		fontSize: font.sm,
		lineHeight: "1.25rem",
	},
	paragraph: {
		wordBreak: "break-all",
		fontFamily: font.mono,
		fontSize: font.xs,
		lineHeight: "1rem",
	},
	events: { border: `1px solid ${color.border}`, borderRadius: radius.md },
	eventSummary: { cursor: "pointer", padding: space.lg, fontWeight: 500 },
	eventPanel: {
		display: "flex",
		flexDirection: "column",
		gap: space.md,
		borderTop: `1px solid ${color.border}`,
		padding: space.lg,
	},
	eventRows: { display: "grid", gap: space.half },
	eventPayload: {
		maxHeight: "20rem",
		overflow: "auto",
		borderRadius: radius.md,
		backgroundColor: `color-mix(in oklab, ${color.muted} 20%, transparent)`,
		padding: space.lg,
	},
	pageControls: {
		display: "flex",
		alignItems: "center",
		gap: space.md,
	},
})

const PAGE_SIZE = 50

function RecordedEvents({ events }: { readonly events: ReadonlyArray<JsonSessionEvent> }) {
	const [filter, setFilter] = useState("")
	const [page, setPage] = useState(0)
	const [selectedId, setSelectedId] = useState<string | null>(null)
	const { types, pageCount, currentPage, rows } = recordedEventsPage(events, filter, page)
	const showPage = (next: number) => {
		setPage(next)
		setSelectedId(null)
	}

	return (
		<details {...stylex.props(styles.events)}>
			<summary {...stylex.props(ui.body, styles.eventSummary)}>Recorded events</summary>
			<section aria-label="Recorded events" {...stylex.props(styles.eventPanel)}>
				<Field label="Event type">
					<Select
						value={filter}
						onChange={(event) => {
							setFilter(event.currentTarget.value)
							showPage(0)
						}}
					>
						<option value="">All event types</option>
						{types.map((type) => (
							<option key={type} value={type}>
								{type}
							</option>
						))}
					</Select>
				</Field>
				{rows.length === 0 ? (
					<p {...stylex.props(ui.hint)}>No matching events.</p>
				) : (
					<ol aria-label="Matching events" {...stylex.props(styles.eventRows)}>
						{rows.map((event) => (
							<li key={event.id}>
								<Button
									type="button"
									variant={event.id === selectedId ? "outline" : "ghost"}
									size="sm"
									aria-expanded={event.id === selectedId}
									onClick={() => setSelectedId(event.id === selectedId ? null : event.id)}
								>
									#{event.seq} {event.type}
								</Button>
								{event.id === selectedId ? (
									<pre
										aria-label="Selected event JSON"
										tabIndex={0}
										{...stylex.props(ui.codeSmall, styles.eventPayload)}
									>
										{JSON.stringify(event, null, 2)}
									</pre>
								) : null}
							</li>
						))}
					</ol>
				)}
				{pageCount > 1 ? (
					<div {...stylex.props(styles.pageControls)}>
						<Button
							size="sm"
							variant="outline"
							disabled={currentPage === 0}
							onClick={() => showPage(currentPage - 1)}
						>
							Previous events
						</Button>
						<span {...stylex.props(ui.body)}>
							Page {currentPage + 1} of {pageCount}
						</span>
						<Button
							size="sm"
							variant="outline"
							disabled={currentPage + 1 >= pageCount}
							onClick={() => showPage(currentPage + 1)}
						>
							Next events
						</Button>
					</div>
				) : null}
			</section>
		</details>
	)
}

export function SessionDiagnostics({
	session,
	canSelectRuntime,
}: {
	readonly session: JsonSession
	readonly canSelectRuntime: boolean
}): React.JSX.Element {
	const trace = useQuery({
		queryKey: ["session-trace", session.id],
		queryFn: ({ signal }) => loadSessionTrace(session.id, signal),
		staleTime: Infinity,
		gcTime: 0,
		retry: false,
	})
	const [page, setPage] = useState(0)
	const data = trace.data
	const requests = data === undefined ? [] : modelRequestsOf(data.events)
	const usage = data?.session.usage ?? session.usage
	const runtime = session.runtime ?? session.agent
	return (
		<section aria-label="Session details" {...stylex.props(styles.section)}>
			<div {...stylex.props(styles.toolbar)}>
				<h2 {...stylex.props(ui.label)}>Session details</h2>
				<div {...stylex.props(styles.row)}>
					<Button
						size="sm"
						variant="outline"
						disabled={trace.isFetching}
						onClick={() => {
							setPage(0)
							void trace.refetch()
						}}
					>
						Refresh details
					</Button>
					<Button
						size="sm"
						variant="outline"
						disabled={data === undefined || trace.isFetching}
						onClick={() => {
							if (data !== undefined) {
								downloadSessionTrace(data)
							}
						}}
					>
						Export trace
					</Button>
				</div>
			</div>
			<DescriptionList>
				<Description label="Harness">{harnessLabel(runtime.harness)}</Description>
				<Description label="Model">{runtime.model.id}</Description>
				<Description label="Agent version">{session.agent.version}</Description>
				<Description label="Input tokens">{usage.input_tokens.toLocaleString()}</Description>
				<Description label="Output tokens">{usage.output_tokens.toLocaleString()}</Description>
				<Description label="Cache read tokens">
					{(usage.cache_read_input_tokens ?? 0).toLocaleString()}
				</Description>
				<Description label="Cache write tokens">
					{(usage.cache_creation_input_tokens ?? 0).toLocaleString()}
				</Description>
			</DescriptionList>
			<SessionRuntimeControl session={session} available={canSelectRuntime} />
			{trace.isPending ? <p role="status">Loading event history…</p> : null}
			{trace.error === null ? null : <Callout tone="error">{errorMessage(trace.error)}</Callout>}
			{data === undefined ? null : (
				<>
					<p {...stylex.props(ui.hint)}>
						{data.events.length.toLocaleString()} events through sequence {data.through_seq}.
						Refresh to include newer events.
					</p>
					<RecordedEvents key={session.id} events={data.events} />
					<h3 {...stylex.props(ui.label)}>Model request spans</h3>
					<p {...stylex.props(ui.hint)}>
						Elapsed time covers the recorded harness work and can include tool calls.
					</p>
					{requests.length === 0 ? (
						<p {...stylex.props(ui.hint)}>No model request timings were recorded.</p>
					) : (
						<ol {...stylex.props(styles.list)}>
							{requests.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((request) => (
								<li key={request.id} {...stylex.props(styles.item, styles.requestDivider)}>
									<div>
										<p {...stylex.props(styles.paragraph)}>{request.id}</p>
										{request.started === null ? (
											"Start time unavailable"
										) : (
											<time dateTime={request.started}>
												{new Date(request.started).toLocaleString()}
											</time>
										)}
									</div>
									<span>
										{!request.completed
											? "No completion recorded"
											: request.failed
												? "Error recorded"
												: request.failed === null
													? "Outcome unavailable"
													: "Completed"}
										{request.elapsed_ms === null
											? ""
											: ` · ${(request.elapsed_ms / 1000).toLocaleString()} s`}
									</span>
								</li>
							))}
						</ol>
					)}
					{requests.length <= PAGE_SIZE ? null : (
						<div {...stylex.props(styles.pageControls)}>
							<Button
								size="sm"
								variant="outline"
								disabled={page === 0}
								onClick={() => setPage(page - 1)}
							>
								Previous requests
							</Button>
							<span {...stylex.props(ui.body)}>
								Page {page + 1} of {Math.ceil(requests.length / PAGE_SIZE)}
							</span>
							<Button
								size="sm"
								variant="outline"
								disabled={(page + 1) * PAGE_SIZE >= requests.length}
								onClick={() => setPage(page + 1)}
							>
								Next requests
							</Button>
						</div>
					)}
				</>
			)}
		</section>
	)
}
