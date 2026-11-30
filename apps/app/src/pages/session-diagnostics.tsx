import { isAgentHarness } from "@checkfu/sdk/AgentInput"
import { harnessLabels } from "../harness-labels.ts"
import { SessionRuntimeSettings } from "./session-runtime-settings.tsx"
import type { JsonSession } from "@checkfu/sdk/client"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Description, DescriptionList } from "@checkfu/ui/page-header"
import { useQuery } from "@tanstack/react-query"
import { useState } from "react"
import type * as React from "react"
import { errorMessage } from "../api.ts"
import { downloadSessionTrace, loadSessionTrace } from "../session-diagnostics.ts"
import { modelRequestsOf } from "../session-timing.ts"

const PAGE_SIZE = 50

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
		<section aria-label="Session details" className="space-y-4 rounded-lg border p-4">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h2 className="text-sm font-medium">Session details</h2>
				<div className="flex gap-2">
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
				<Description label="Harness">
					{isAgentHarness(runtime.harness) ? harnessLabels[runtime.harness] : runtime.harness}
				</Description>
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
			{session.archived_at === null &&
			session.status !== "terminated" &&
			isAgentHarness(runtime.harness) ? (
				<SessionRuntimeSettings
					key={`${runtime.harness}/${runtime.model.id}`}
					sessionId={session.id}
					harness={runtime.harness}
					model={runtime.model.id}
					available={canSelectRuntime}
				/>
			) : null}
			{trace.isPending ? <p role="status">Loading event history…</p> : null}
			{trace.error === null ? null : <Callout tone="error">{errorMessage(trace.error)}</Callout>}
			{data === undefined ? null : (
				<>
					<p className="text-sm text-muted-foreground">
						{data.events.length.toLocaleString()} events through sequence {data.through_seq}.
						Refresh to include newer events.
					</p>
					<h3 className="text-sm font-medium">Model request spans</h3>
					<p className="text-sm text-muted-foreground">
						Elapsed time covers the recorded harness work and can include tool calls.
					</p>
					{requests.length === 0 ? (
						<p className="text-sm text-muted-foreground">No model request timings were recorded.</p>
					) : (
						<ol className="divide-y rounded-md border">
							{requests.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((request) => (
								<li
									key={request.id}
									className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm"
								>
									<div>
										<p className="break-all font-mono text-xs">{request.id}</p>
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
						<div className="flex items-center gap-2">
							<Button
								size="sm"
								variant="outline"
								disabled={page === 0}
								onClick={() => setPage(page - 1)}
							>
								Previous requests
							</Button>
							<span className="text-sm">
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
