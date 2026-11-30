import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { shortId, timeAgo } from "@checkfu/ui/format"
import { Description, DescriptionList, PageHeader } from "@checkfu/ui/page-header"
import { DataTable } from "@checkfu/ui/table"
import type { JsonAutomation } from "@checkfu/sdk/client"
import { useQuery, useSuspenseInfiniteQuery, useSuspenseQuery } from "@tanstack/react-query"
import { getRouteApi, Link } from "@tanstack/react-router"
import { lazy, Suspense, useState } from "react"
import type * as React from "react"
import { checkfu, errorMessage, isSignedOut } from "../api.ts"
import type { JsonAutomationRun } from "../api.ts"
import { firingLabel, messageOf } from "../automation-draft.ts"
import { automationDetailQuery } from "../incoming-automation.ts"
import { agentQuery, automationRunsQuery, present } from "../queries.ts"
import { Status } from "../status.tsx"
import { ActionReceipt } from "../action-receipt.tsx"
import { useAction, useSubmissionKey } from "../use-action.ts"
import { AutomationContextSummary } from "./automation-context-summary.tsx"

const styles = stylex.create({
	list: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.half,
	},
	section: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.md,
	},
	preformatted: {
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		backgroundColor: `color-mix(in oklab, ${color.muted} 40%, transparent)`,
		padding: space.xl,
		fontSize: font.control,
		whiteSpace: "pre-wrap",
	},
	detailsLink: {
		fontFamily: font.mono,
		fontSize: font.xs,
		lineHeight: "1rem",
		textDecorationLine: { default: null, ":hover": "underline" },
	},
})

const AutomationEditor = lazy(async () => ({
	default: (await import("./automation-editor.tsx")).AutomationEditor,
}))

const detail = getRouteApi("/_app/automations/$automationId")

function Schedule({ automation }: { readonly automation: JsonAutomation }): React.JSX.Element {
	return (
		<span>
			<span {...stylex.props(ui.code)}>{automation.schedule.expression}</span>{" "}
			<span {...stylex.props(ui.muted)}>{automation.schedule.timezone}</span>
		</span>
	)
}

export function AutomationPage(): React.JSX.Element {
	const { automationId } = detail.useParams()
	const automation = present(useSuspenseQuery(automationDetailQuery(automationId)))
	if (automation.type === "automation") {
		return <AutomationView key={automation.id} automation={automation} />
	}
	return (
		<>
			<PageHeader
				title={automation.name}
				id={automation.id}
				breadcrumb={<Link to="/integrations">Integrations</Link>}
				accessory={
					<Status status={automation.archived_at === null ? automation.status : "archived"} />
				}
				description={automation.description ?? undefined}
			/>
			<AutomationRuns id={automation.id} zone={automation.schedule?.timezone ?? "UTC"} />
		</>
	)
}

const invalidates = [["automations"]] as const

export function AutomationView({
	automation,
}: {
	readonly automation: JsonAutomation
}): React.JSX.Element {
	const [editBase, setEditBase] = useState<JsonAutomation | null>(null)
	const [queuedRun, setQueuedRun] = useState<number | null>(null)
	const runKey = useSubmissionKey()
	const runNow = useAction((key: string) => checkfu.automations.run(automation.id, key), {
		invalidates,
		then: (started) => {
			runKey.settle()
			setQueuedRun(started.listed === null ? started.run : null)
		},
	})
	const pause = useAction(() => checkfu.automations.pause(automation.id), { invalidates })
	const unpause = useAction(() => checkfu.automations.unpause(automation.id), { invalidates })
	const archive = useAction(checkfu.automations.archive, { invalidates })
	const exportProject = useAction(async (id: string) => {
		const { exportSavedAutomation } = await import("../automation-export.ts")
		await exportSavedAutomation(id)
	})
	const archived = automation.status === "archived"
	const agent = useQuery({
		...agentQuery(automation.agent.id),
		enabled: !archived && editBase === null,
	})
	const newerVersion =
		!archived &&
		agent.isSuccess &&
		agent.data.archived_at === null &&
		agent.data.version > automation.agent.version
			? agent.data.version
			: undefined
	const repin = useAction(
		(version: number) =>
			checkfu.automations.update(automation.id, {
				agent: { type: "agent", id: automation.agent.id, version },
				revision: automation.revision,
			}),
		{ invalidates },
	)
	const busy =
		runNow.pending || pause.blocked || unpause.blocked || archive.blocked || repin.blocked
	const error =
		runNow.error ??
		[pause, unpause, archive].find(
			(action) => action.receipt === undefined && action.error !== undefined,
		)?.error ??
		exportProject.error
	return (
		<>
			<ActionReceipt receipt={pause.receipt} onVisible={pause.confirmReceipt} />
			<ActionReceipt receipt={unpause.receipt} onVisible={unpause.confirmReceipt} />
			<ActionReceipt receipt={archive.receipt} onVisible={archive.confirmReceipt} />
			<ActionReceipt receipt={repin.receipt} onVisible={repin.confirmReceipt} />
			<PageHeader
				title={automation.name}
				id={automation.id}
				breadcrumb={<Link to="/automations">Automations</Link>}
				accessory={<Status status={automation.status} />}
				description={automation.description ?? undefined}
				actions={
					archived || editBase !== null ? undefined : (
						<>
							<Button
								size="sm"
								variant="outline"
								disabled={exportProject.pending}
								onClick={() => exportProject.run(automation.id)}
							>
								Export as code
							</Button>
							<Button
								size="sm"
								disabled={busy}
								onClick={() => runNow.run(runKey.keyFor(automation.id))}
							>
								Run now
							</Button>
							{automation.status === "paused" ? (
								<Button variant="outline" size="sm" disabled={busy} onClick={() => unpause.run()}>
									Resume
								</Button>
							) : (
								<Button variant="outline" size="sm" disabled={busy} onClick={() => pause.run()}>
									Pause
								</Button>
							)}
							<Button
								variant="outline"
								size="sm"
								disabled={busy}
								onClick={() => setEditBase(automation)}
							>
								Edit
							</Button>
							<Button
								variant="destructive"
								size="sm"
								disabled={busy}
								onClick={() => archive.run(automation.id, automation.revision)}
							>
								Archive
							</Button>
						</>
					)
				}
			/>
			{error === undefined ? null : <Callout tone="error">{error}</Callout>}
			{repin.error === undefined ? null : <Callout tone="error">{repin.error}</Callout>}
			{queuedRun === null ? null : (
				<Callout>
					Run #{queuedRun} is queued and not listed yet. It will appear under Runs once it starts;
					reload to check rather than running it again.
				</Callout>
			)}
			{editBase === null ? (
				<>
					<AutomationDetails
						automation={automation}
						repin={
							newerVersion === undefined ? undefined : (
								<Button
									variant="outline"
									size="sm"
									disabled={busy}
									onClick={() => repin.run(newerVersion)}
								>
									Use v{newerVersion}
								</Button>
							)
						}
					/>
					<AutomationRuns id={automation.id} zone={automation.schedule.timezone} />
				</>
			) : (
				<Suspense fallback={<p role="status">Loading automation editor…</p>}>
					<AutomationEditor initial={editBase} onClose={() => setEditBase(null)} />
				</Suspense>
			)}
		</>
	)
}

const pauseGuidance = (reason: string | null): string | undefined => {
	switch (reason) {
		case "manual":
			return undefined
		case "agent_unavailable":
			return "The selected agent or version is unavailable. Choose an available agent version, then resume the automation."
		case "environment_unavailable":
			return "The selected environment is unavailable. Choose an available environment, then resume the automation."
		case "resource_unavailable":
			return "An input required to start the session is unavailable. Check the failed run for details, correct the input, then resume the automation."
		case "schedule_exhausted":
			return "The schedule has no upcoming runs. Update the schedule, then resume the automation."
		case null:
			return "This automation is paused. Check its latest run for details before resuming."
		default:
			return (
				"This automation is paused (" +
				reason +
				"). Check its latest run for details before resuming."
			)
	}
}

function AutomationDetails({
	automation,
	repin,
}: {
	readonly automation: JsonAutomation
	readonly repin?: React.ReactNode
}): React.JSX.Element {
	const zone = automation.schedule.timezone
	const guidance =
		automation.status === "paused" ? pauseGuidance(automation.pause_reason) : undefined
	return (
		<>
			{guidance === undefined ? null : <Callout>{guidance}</Callout>}
			<DescriptionList>
				<Description label="Agent">
					<Link
						to="/agents/$agentId"
						params={{ agentId: automation.agent.id }}
						search={{ version: automation.agent.version }}
						{...stylex.props(ui.link)}
					>
						{shortId(automation.agent.id)}
					</Link>{" "}
					<span {...stylex.props(ui.muted)}>pinned to v{automation.agent.version}</span> {repin}
				</Description>
				<Description label="Environment">
					<Link
						to="/environments/$environmentId"
						params={{ environmentId: automation.environment_id }}
						{...stylex.props(ui.link)}
					>
						{shortId(automation.environment_id)}
					</Link>
				</Description>
				<Description label="Schedule">
					<Schedule automation={automation} />
				</Description>
				<Description label="Next runs">
					{automation.upcoming_runs_at.length === 0 ? (
						"None"
					) : (
						<ul {...stylex.props(styles.list)}>
							{automation.upcoming_runs_at.map((at) => (
								<li key={at}>{firingLabel(at, zone)}</li>
							))}
						</ul>
					)}
				</Description>
				<Description label="Runs">{automation.run_count}</Description>
				<Description label="Last run">
					{automation.last_run_at === null ? "Never" : timeAgo(automation.last_run_at)}
				</Description>
				<Description label="Created">{timeAgo(automation.created_at)}</Description>
			</DescriptionList>
			<AutomationContextSummary automation={automation} />
			<section {...stylex.props(styles.section)}>
				<h2 {...stylex.props(ui.label)}>Message</h2>
				<pre {...stylex.props(styles.preformatted)}>{messageOf(automation)}</pre>
			</section>
		</>
	)
}

function AutomationRuns({
	id,
	zone,
}: {
	readonly id: string
	readonly zone: string
}): React.JSX.Element {
	const runs = useSuspenseInfiniteQuery(automationRunsQuery(id))
	const rows = runs.data.pages.flatMap((page) => page.data)
	return (
		<section {...stylex.props(styles.section)}>
			<h2 {...stylex.props(ui.label)}>Runs</h2>
			<DataTable
				rows={rows}
				rowKey={(run) => String(run.run)}
				empty="No runs yet."
				columns={[
					{ key: "run", header: "Run", cell: (run) => `#${run.run}` },
					{
						key: "trigger",
						header: "Trigger",
						cell: (run: JsonAutomationRun) =>
							run.trigger.type === "manual"
								? "On request"
								: `Scheduled for ${firingLabel(run.trigger.scheduled_at, zone)}`,
					},
					{ key: "status", header: "Status", cell: (run) => <Status status={run.status} /> },
					{
						key: "session",
						header: "Session",
						cell: (run) =>
							run.session_id === null ? (
								<span {...stylex.props(ui.muted)}>{run.error?.message ?? "—"}</span>
							) : (
								<Link
									to="/sessions/$sessionId"
									params={{ sessionId: run.session_id }}
									{...stylex.props(styles.detailsLink)}
								>
									{shortId(run.session_id)}
								</Link>
							),
					},
					{
						key: "when",
						header: "When",
						cell: (run) => timeAgo(run.created_at),
						xstyle: ui.muted,
					},
				]}
			/>
			{runs.hasNextPage ? (
				<Button
					variant="outline"
					size="sm"
					disabled={runs.isFetchingNextPage}
					onClick={() => void runs.fetchNextPage()}
				>
					Older runs
				</Button>
			) : null}
			{runs.isFetchNextPageError && !isSignedOut(runs.error) ? (
				<Callout tone="error">{errorMessage(runs.error)}</Callout>
			) : null}
		</section>
	)
}
