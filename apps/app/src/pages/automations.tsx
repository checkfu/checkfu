import { canonicalProjectJson } from "@checkfu/authoring/project"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { shortId, timeAgo } from "@checkfu/ui/format"
import { Input, Textarea } from "@checkfu/ui/input"
import { Description, DescriptionList, PageHeader } from "@checkfu/ui/page-header"
import { DataTable } from "@checkfu/ui/table"
import type { JsonAutomation } from "@checkfu/sdk/client"
import {
	useQuery,
	useQueryClient,
	useSuspenseInfiniteQuery,
	useSuspenseQuery,
} from "@tanstack/react-query"
import { getRouteApi, Link, useNavigate } from "@tanstack/react-router"
import { PlusIcon } from "lucide-react"
import { useState } from "react"
import type * as React from "react"
import { ApiError, checkfu, errorMessage, isSignedOut, saveAutomationEdit } from "../api.ts"
import type { AutomationEditReview, JsonAutomationRun } from "../api.ts"
import {
	draftOf,
	emptyDraft,
	firingLabel,
	localTimezone,
	messageOf,
	rebaseDraft,
} from "../automation-draft.ts"
import type { AutomationDraft } from "../automation-draft.ts"
import { OptionPicker } from "../option-picker.tsx"
import type { Choices } from "../option-picker.tsx"
import { Pager } from "../pager.tsx"
import {
	agentChoices,
	agentQuery,
	automationQuery,
	automationRunsQuery,
	automationsPage,
	environmentChoices,
	fileQuery,
	present,
} from "../queries.ts"
import { useAutomationOptions } from "./automation-options.ts"
import { Status } from "../status.tsx"
import { ActionReceipt } from "../action-receipt.tsx"
import { useAction, useSubmissionKey } from "../use-action.ts"
import { scheduledBody } from "../session-schedule.ts"
import type { SessionScheduleSeed } from "../session-schedule.ts"
import { AutomationContextFields } from "./automation-context-fields.tsx"
import { useAutomationContext } from "./automation-context-state.ts"
import { AutomationContextSummary } from "./automation-context-summary.tsx"

const list = getRouteApi("/_app/automations/")
const detail = getRouteApi("/_app/automations/$automationId")

export function AutomationsPage(): React.JSX.Element {
	const search = list.useSearch()
	const page = useSuspenseQuery(automationsPage(search.page)).data
	return (
		<>
			<PageHeader
				title="Automations"
				description="Agents that start a session on a schedule."
				actions={
					<Button size="sm" asChild>
						<Link to="/automations/new">
							<PlusIcon /> New automation
						</Link>
					</Button>
				}
			/>
			<DataTable
				rows={page.data}
				rowKey={(automation) => automation.id}
				empty="No automations yet."
				columns={[
					{
						key: "name",
						header: "Name",
						cell: (automation) => (
							<Link
								to="/automations/$automationId"
								params={{ automationId: automation.id }}
								className="hover:underline"
							>
								{automation.name}
							</Link>
						),
					},
					{
						key: "schedule",
						header: "Schedule",
						cell: (automation) => <Schedule automation={automation} />,
					},
					{
						key: "status",
						header: "Status",
						cell: (automation) => <Status status={automation.status} />,
					},
					{
						key: "next",
						header: "Next run",
						cell: (automation) => {
							const next = automation.upcoming_runs_at[0]
							return next === undefined ? "—" : firingLabel(next, automation.schedule.timezone)
						},
						className: "text-muted-foreground",
					},
					{
						key: "last",
						header: "Last run",
						cell: (automation) =>
							automation.last_run_at === null ? "Never" : timeAgo(automation.last_run_at),
						className: "text-muted-foreground",
					},
				]}
			/>
			<Pager next={page.next_page} paged={search.page !== undefined} />
		</>
	)
}

function Schedule({ automation }: { readonly automation: JsonAutomation }): React.JSX.Element {
	return (
		<span>
			<span className="font-mono">{automation.schedule.expression}</span>{" "}
			<span className="text-muted-foreground">{automation.schedule.timezone}</span>
		</span>
	)
}

const unavailable = (options: Choices<{ readonly id: string }>) =>
	options.items.length === 0 &&
	options.more === null &&
	!options.pending &&
	options.error === undefined

function AutomationForm({
	draft,
	onChange,
	submitLabel,
	pending,
	error,
	onSubmit,
	onCancel,
	saved,
	seedReferences,
	retry,
}: {
	readonly draft: AutomationDraft
	readonly onChange: React.Dispatch<React.SetStateAction<AutomationDraft>>
	readonly submitLabel: string
	readonly pending: boolean
	readonly error: string | undefined
	readonly onSubmit: (draft: AutomationDraft) => void
	readonly onCancel?: () => void
	readonly saved?: AutomationDraft
	readonly seedReferences?: Pick<AutomationDraft, "agentId" | "environmentId"> | undefined
	readonly retry?: AutomationDraft | undefined
}): React.JSX.Element {
	const { agentOptions, environmentOptions, agent, environment, selectedAgent } =
		useAutomationOptions(retry ?? draft, saved ?? retry ?? seedReferences)
	const set = (changes: Partial<AutomationDraft>) =>
		onChange((current) => ({ ...current, ...changes }))
	const shown = selectedAgent.data
	const context = useAutomationContext(draft.context, shown)
	const [uploadBlocked, setUploadBlocked] = useState(false)
	const needsContext =
		saved === undefined ||
		saved.agentId !== draft.agentId ||
		saved.agentPin?.version !== draft.agentPin?.version ||
		saved.environmentId !== draft.environmentId ||
		canonicalProjectJson(saved.context) !== canonicalProjectJson(draft.context)
	const canSubmit =
		!pending &&
		!uploadBlocked &&
		(retry !== undefined ||
			!needsContext ||
			(context.ready && shown !== undefined && environment.id !== ""))
	if (retry === undefined && (unavailable(agentOptions) || unavailable(environmentOptions))) {
		return (
			<Callout>
				An automation needs an{" "}
				<Link to="/agents/new" className="underline">
					agent
				</Link>{" "}
				and an{" "}
				<Link to="/environments/new" className="underline">
					environment
				</Link>
				.
			</Callout>
		)
	}
	return (
		<form
			className="max-w-2xl"
			onSubmit={(event) => {
				event.preventDefault()
				if (!canSubmit) {
					return
				}
				if (retry !== undefined) {
					onSubmit(retry)
				} else if (!needsContext) {
					onSubmit(draft)
				} else if (shown !== undefined) {
					onSubmit({
						...draft,
						agentId: agent.id,
						agentPin: { id: shown.id, version: shown.version },
						environmentId: environment.id,
					})
				}
			}}
		>
			<fieldset disabled={pending} className="min-w-0 space-y-4">
				<Field label="Name">
					<Input
						required
						value={draft.name}
						onChange={(event) => set({ name: event.target.value })}
					/>
				</Field>
				<Field label="Description">
					<Input
						value={draft.description}
						onChange={(event) => set({ description: event.target.value })}
					/>
				</Field>
				<OptionPicker
					label="Agent"
					noun="agents"
					placeholder="Choose an agent"
					options={agentOptions}
					value={agent}
					onChange={(agentId) => set({ agentId })}
					describe={(option) => option.label}
				/>
				<OptionPicker
					label="Environment"
					noun="environments"
					placeholder="Choose an environment"
					options={environmentOptions}
					value={environment}
					onChange={(environmentId) => set({ environmentId })}
					describe={(option) => option.label}
				/>
				{retry?.agentPin !== undefined ? (
					<p className="text-sm text-muted-foreground">
						Retry uses agent v{retry.agentPin.version} from the original request.
					</p>
				) : selectedAgent.isError ? (
					<Callout tone="error">
						The agent could not be loaded: {errorMessage(selectedAgent.error)}
						<Button type="button" variant="ghost" onClick={() => void selectedAgent.refetch()}>
							Retry
						</Button>
					</Callout>
				) : shown === undefined ? (
					<p role="status">Loading agent configuration…</p>
				) : (
					<p className="text-sm text-muted-foreground">Runs use agent v{shown.version}.</p>
				)}
				<AutomationContextFields
					context={draft.context}
					onChange={(update) =>
						onChange((current) => ({ ...current, context: update(current.context) }))
					}
					agent={shown}
					state={context}
					onUploadBlocked={setUploadBlocked}
					error={error}
				/>
				<Field label="Message" description="What each run's session starts with.">
					<Textarea
						required
						value={draft.message}
						onChange={(event) => set({ message: event.target.value })}
					/>
				</Field>
				<div className="grid gap-4 sm:grid-cols-2">
					<Field
						label="Schedule"
						description="A five-field cron expression that names one minute, such as 0 9 * * 1-5."
					>
						<Input
							required
							className="font-mono"
							value={draft.expression}
							onChange={(event) => set({ expression: event.target.value })}
						/>
					</Field>
					<Field label="Timezone" description="An IANA name, such as America/New_York.">
						<Input
							required
							value={draft.timezone}
							onChange={(event) => set({ timezone: event.target.value })}
						/>
					</Field>
				</div>
				{error === undefined ? null : <Callout tone="error">{error}</Callout>}
				<div className="flex gap-2">
					<Button type="submit" disabled={!canSubmit}>
						{submitLabel}
					</Button>
					{onCancel === undefined ? null : (
						<Button type="button" variant="outline" onClick={onCancel}>
							Cancel
						</Button>
					)}
				</div>
			</fieldset>
		</form>
	)
}

export function NewAutomationPage({
	seed,
}: {
	readonly seed?: SessionScheduleSeed | undefined
}): React.JSX.Element {
	const navigate = useNavigate()
	const queryClient = useQueryClient()
	const [draft, setDraft] = useState(
		() =>
			seed?.draft ?? {
				...emptyDraft(localTimezone()),
				agentId: queryClient.getQueryData(agentChoices.queryKey)?.pages[0]?.data[0]?.id ?? "",
				environmentId:
					queryClient.getQueryData(environmentChoices.queryKey)?.pages[0]?.data[0]?.id ?? "",
			},
	)
	const createKey = useSubmissionKey()
	const [lastSubmission, setLastSubmission] = useState<{
		readonly intent: string
		readonly submitted: AutomationDraft
		readonly body: ReturnType<typeof scheduledBody>
	}>()
	const intent = canonicalProjectJson(draft)
	const retry = lastSubmission?.intent === intent ? lastSubmission : undefined
	const create = useAction(
		async (submitted: AutomationDraft, body: ReturnType<typeof scheduledBody>) => {
			const automation = await checkfu.automations
				.create(body, createKey.keyFor(body))
				.catch(async (error: unknown) => {
					await refreshMissingFiles(error, submitted, queryClient)
					throw error
				})
			createKey.settle()
			return automation
		},
		{
			invalidates: [["automations"]],
			then: (automation) =>
				void navigate({
					to: "/automations/$automationId",
					params: { automationId: automation.id },
				}),
		},
	)
	return (
		<>
			<PageHeader title="New automation" breadcrumb={<Link to="/automations">Automations</Link>} />
			{seed === undefined ? null : (
				<Callout className="mb-4 max-w-2xl">
					<p>
						Starting from{" "}
						<Link
							to="/sessions/$sessionId"
							params={{ sessionId: seed.sessionId }}
							className="underline"
						>
							{seed.title}
						</Link>
						. Each run starts a new workspace. Review the task copied from the first message.
					</p>
					{seed.hasRepositories ? (
						<p className="mt-2">
							Repository credentials are not copied. Scheduled runs currently support public
							repositories.
						</p>
					) : null}
				</Callout>
			)}
			<ActionReceipt
				receipt={create.receipt}
				href={(id) => `/automations/${encodeURIComponent(id)}`}
			/>
			<AutomationForm
				seedReferences={seed?.draft}
				draft={draft}
				onChange={setDraft}
				submitLabel="Create automation"
				pending={create.blocked}
				error={create.receipt === undefined ? create.error : undefined}
				retry={retry?.submitted}
				onSubmit={(submitted) => {
					const submission = retry ?? { intent, submitted, body: scheduledBody(submitted, seed) }
					setLastSubmission(submission)
					create.run(submission.submitted, submission.body)
				}}
			/>
		</>
	)
}

export function AutomationPage(): React.JSX.Element {
	const { automationId } = detail.useParams()
	const automation = present(useSuspenseQuery(automationQuery(automationId)))
	return <AutomationView key={automation.id} automation={automation} />
}

interface Edit {
	readonly base: JsonAutomation
	readonly draft: AutomationDraft
	readonly review?: AutomationEditReview
}

const invalidates = [["automations"]] as const

const refreshMissingFiles = async (
	error: unknown,
	draft: AutomationDraft,
	queryClient: ReturnType<typeof useQueryClient>,
) => {
	if (error instanceof ApiError && error.status === 404) {
		await Promise.all(
			draft.context.resources.flatMap((resource) =>
				resource.type === "file"
					? [
							queryClient.invalidateQueries({
								queryKey: fileQuery(resource.fileId).queryKey,
								exact: true,
							}),
						]
					: [],
			),
		)
	}
}

function AutomationEditor({
	initial,
	onClose,
}: {
	readonly initial: JsonAutomation
	readonly onClose: () => void
}): React.JSX.Element {
	const [edit, setEdit] = useState<Edit>(() => ({ base: initial, draft: draftOf(initial) }))
	const queryClient = useQueryClient()
	const save = useAction(
		async (base: JsonAutomation, submitted: AutomationDraft) => {
			try {
				return await saveAutomationEdit(base, submitted)
			} catch (error) {
				await refreshMissingFiles(error, submitted, queryClient)
				throw error
			}
		},
		{
			invalidates,
			then: (review, base, submitted) => {
				if (review === undefined) {
					onClose()
					return
				}
				setEdit({
					base: review.latest,
					draft: rebaseDraft(draftOf(base), submitted, draftOf(review.latest)),
					review,
				})
			},
		},
	)
	return (
		<>
			{edit.review === undefined ? null : (
				<Callout tone="error" className="mb-4 max-w-2xl">
					{edit.review.conflicts.length === 0 ? (
						<p>The automation changed again while saving. Your edits are still here.</p>
					) : (
						<>
							<p>
								These fields changed while you were editing. Review the latest values before saving
								your edits.
							</p>
							<ul className="mt-2 space-y-1">
								{edit.review.conflicts.map(({ label, value }) => (
									<li key={label} className="break-words">
										<strong>{label}</strong>{" "}
										<span className="whitespace-pre-wrap">{value || "None"}</span>
									</li>
								))}
							</ul>
						</>
					)}
				</Callout>
			)}
			<ActionReceipt
				receipt={save.receipt}
				onVisible={async () => {
					await save.confirmReceipt()
					onClose()
				}}
			/>
			<AutomationForm
				saved={draftOf(edit.base)}
				draft={edit.draft}
				onChange={(update) =>
					setEdit((current) => ({
						...current,
						draft: typeof update === "function" ? update(current.draft) : update,
					}))
				}
				submitLabel={edit.review === undefined ? "Save" : "Save my edits"}
				pending={save.blocked}
				error={save.receipt === undefined ? save.error : undefined}
				onSubmit={(submitted) => save.run(edit.base, submitted)}
				onCancel={onClose}
			/>
		</>
	)
}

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
					<AutomationRuns automation={automation} />
				</>
			) : (
				<AutomationEditor initial={editBase} onClose={() => setEditBase(null)} />
			)}
		</>
	)
}

function AutomationDetails({
	automation,
	repin,
}: {
	readonly automation: JsonAutomation
	readonly repin?: React.ReactNode
}): React.JSX.Element {
	const zone = automation.schedule.timezone
	return (
		<>
			{automation.status === "paused" && automation.pause_reason !== "manual" ? (
				<Callout>
					This automation paused itself ({automation.pause_reason}). Fix its agent or environment,
					then resume it.
				</Callout>
			) : null}
			<DescriptionList>
				<Description label="Agent">
					<Link
						to="/agents/$agentId"
						params={{ agentId: automation.agent.id }}
						search={{ version: automation.agent.version }}
						className="hover:underline"
					>
						{shortId(automation.agent.id)}
					</Link>{" "}
					<span className="text-muted-foreground">pinned to v{automation.agent.version}</span>{" "}
					{repin}
				</Description>
				<Description label="Environment">
					<Link
						to="/environments/$environmentId"
						params={{ environmentId: automation.environment_id }}
						className="hover:underline"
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
						<ul className="space-y-0.5">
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
			<section className="space-y-2">
				<h2 className="text-sm font-medium">Message</h2>
				<pre className="rounded-lg border bg-muted/40 p-4 text-control whitespace-pre-wrap">
					{messageOf(automation)}
				</pre>
			</section>
		</>
	)
}

function AutomationRuns({
	automation,
}: {
	readonly automation: JsonAutomation
}): React.JSX.Element {
	const runs = useSuspenseInfiniteQuery(automationRunsQuery(automation.id))
	const rows = runs.data.pages.flatMap((page) => page.data)
	return (
		<section className="space-y-2">
			<h2 className="text-sm font-medium">Runs</h2>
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
								: `Scheduled for ${firingLabel(run.trigger.scheduled_at, automation.schedule.timezone)}`,
					},
					{ key: "status", header: "Status", cell: (run) => <Status status={run.status} /> },
					{
						key: "session",
						header: "Session",
						cell: (run) =>
							run.session_id === null ? (
								<span className="text-muted-foreground">{run.error?.message ?? "—"}</span>
							) : (
								<Link
									to="/sessions/$sessionId"
									params={{ sessionId: run.session_id }}
									className="font-mono text-xs hover:underline"
								>
									{shortId(run.session_id)}
								</Link>
							),
					},
					{
						key: "when",
						header: "When",
						cell: (run) => timeAgo(run.created_at),
						className: "text-muted-foreground",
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
