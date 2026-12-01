import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import { screen, space } from "@checkfu/ui/tokens.stylex"
import { refreshMissingFiles } from "../automation-file-refresh.ts"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { Input, Textarea } from "@checkfu/ui/input"
import { PageHeader } from "@checkfu/ui/page-header"
import { useQueryClient } from "@tanstack/react-query"
import { Link, useNavigate } from "@tanstack/react-router"
import { lazy, Suspense, useState } from "react"
import type * as React from "react"
import { checkfu, errorMessage } from "../api.ts"
import { emptyDraft, localTimezone, scheduledBody } from "../automation-draft.ts"
import type { AutomationDraft } from "../automation-draft.ts"
import { OptionPicker } from "../option-picker.tsx"
import type { Choices } from "../option-picker.tsx"
import { agentChoices, environmentChoices } from "../queries.ts"
import { useAutomationOptions } from "./automation-options.ts"
import { useAction, useSubmissionKey } from "../use-action.ts"
import type { SessionScheduleSeed } from "../session-schedule.ts"
import { AutomationContextFields } from "./automation-context-fields.tsx"
import { useAutomationContext } from "./automation-context-state.ts"
import { shownMachine } from "./session-machine-choices.ts"

const styles = stylex.create({
	form: {
		maxWidth: "42rem",
	},
	fields: {
		minWidth: "0",
		display: "flex",
		flexDirection: "column",
		rowGap: space.xl,
	},
	columns: {
		display: "grid",
		gap: space.xl,
		gridTemplateColumns: { default: null, [screen.sm]: "repeat(2, minmax(0, 1fr))" },
	},
	row: {
		display: "flex",
		gap: space.md,
	},
	notice: {
		marginBottom: space.xl,
		maxWidth: "42rem",
	},
	spacing: {
		marginTop: space.md,
	},
})

const ActionReceipt = lazy(async () => ({
	default: (await import("../action-receipt.tsx")).ActionReceipt,
}))

const unavailable = (options: Choices<{ readonly id: string }>) =>
	options.items.length === 0 &&
	options.more === null &&
	!options.pending &&
	options.error === undefined

const requiresContextValidation = (saved: AutomationDraft | undefined, draft: AutomationDraft) =>
	saved === undefined ||
	saved.agentId !== draft.agentId ||
	saved.agentPin?.version !== draft.agentPin?.version ||
	saved.environmentId !== draft.environmentId ||
	canonicalJson(saved.context) !== canonicalJson(draft.context)

const focusContext = (section: HTMLElement | null) => section?.focus()

function SelectedAgentStatus({
	retry,
	selectedAgent,
}: {
	readonly retry: AutomationDraft | undefined
	readonly selectedAgent: ReturnType<typeof useAutomationOptions>["selectedAgent"]
}) {
	if (retry?.agentPin !== undefined) {
		return (
			<p {...stylex.props(ui.hint)}>
				Retry uses agent v{retry.agentPin.version} from the original request.
			</p>
		)
	}
	if (selectedAgent.isError) {
		return (
			<Callout tone="error">
				The agent could not be loaded: {errorMessage(selectedAgent.error)}
				<Button type="button" variant="ghost" onClick={() => void selectedAgent.refetch()}>
					Retry
				</Button>
			</Callout>
		)
	}
	if (selectedAgent.data === undefined) {
		return <p role="status">Loading agent configuration…</p>
	}
	return <p {...stylex.props(ui.hint)}>Runs use agent v{selectedAgent.data.version}.</p>
}

export function AutomationForm({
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
	const context = useAutomationContext(draft.context, shown, seedReferences !== undefined)
	const [uploadBlocked, setUploadBlocked] = useState(false)
	const [contextRevealed, setContextRevealed] = useState(false)
	const showContext = seedReferences === undefined || contextRevealed
	const needsContext = requiresContextValidation(saved, draft)
	const contextChecking =
		context.choices.checking ||
		[...context.checks.values()].some((check) => check.state === "pending")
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
				<Link to="/agents/new" {...stylex.props(ui.underlined)}>
					agent
				</Link>{" "}
				and an{" "}
				<Link to="/environments/new" {...stylex.props(ui.underlined)}>
					environment
				</Link>
				.
			</Callout>
		)
	}
	return (
		<form
			{...stylex.props(styles.form)}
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
						context: {
							...draft.context,
							machine: shownMachine(draft.context.machine, context.machineCredentials),
						},
						agentId: agent.id,
						agentPin: { id: shown.id, version: shown.version },
						environmentId: environment.id,
					})
				}
			}}
		>
			<fieldset disabled={pending} {...stylex.props(styles.fields)}>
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
					showIdsForMatchingLabels
				/>
				<OptionPicker
					label="Environment"
					noun="environments"
					placeholder="Choose an environment"
					options={environmentOptions}
					value={environment}
					onChange={(environmentId) => set({ environmentId })}
					describe={(option) => option.label}
					showIdsForMatchingLabels
				/>
				<SelectedAgentStatus retry={retry} selectedAgent={selectedAgent} />
				{showContext ? null : (
					<div>
						<Button
							type="button"
							variant="ghost"
							aria-expanded={false}
							onClick={() => setContextRevealed(true)}
						>
							Resources and credentials
						</Button>
						{retry !== undefined || context.ready ? null : (
							<p role="status" {...stylex.props(ui.hint)}>
								{contextChecking
									? "Checking copied resources and credentials…"
									: "Review resources and credentials to continue."}
							</p>
						)}
					</div>
				)}
				{showContext ? (
					<section
						aria-label={contextRevealed ? "Resources and credentials" : undefined}
						tabIndex={contextRevealed ? -1 : undefined}
						ref={contextRevealed ? focusContext : undefined}
					>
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
					</section>
				) : null}
				<Field label="Message" description="What each run's session starts with.">
					<Textarea
						required
						value={draft.message}
						onChange={(event) => set({ message: event.target.value })}
					/>
				</Field>
				<div {...stylex.props(styles.columns)}>
					<Field
						label="Run once at"
						description="Optional UTC timestamp, such as 2027-01-05T14:00:00Z."
					>
						<Input
							value={draft.onceAt ?? ""}
							onChange={(event) => set({ onceAt: event.target.value })}
						/>
					</Field>
					{draft.onceAt?.trim() ? null : (
						<>
							<Field
								label="Schedule"
								description="A five-field cron expression that names one minute, such as 0 9 * * 1-5."
							>
								<Input
									required
									xstyle={ui.code}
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
						</>
					)}
				</div>
				{error === undefined ? null : <Callout tone="error">{error}</Callout>}
				<div {...stylex.props(styles.row)}>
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
	const intent = canonicalJson(draft)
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
				<Callout xstyle={styles.notice}>
					<p>
						Starting from{" "}
						<Link
							to="/sessions/$sessionId"
							params={{ sessionId: seed.sessionId }}
							{...stylex.props(ui.underlined)}
						>
							{seed.title}
						</Link>
						. Each run starts a new workspace. Review the task copied from the first message.
					</p>
					{seed.hasMachineCredentials ? (
						<p {...stylex.props(styles.spacing)}>
							Machine credential bindings were copied. Select their vaults below to authorize
							scheduled runs; selected vaults may also supply matching MCP credentials.
						</p>
					) : null}
					{seed.hasRepositories ? (
						<p {...stylex.props(styles.spacing)}>
							Repository credentials are not copied. Scheduled runs currently support public
							repositories.
						</p>
					) : null}
				</Callout>
			)}
			{create.receipt !== undefined && (
				<Suspense fallback={<p role="status">Change accepted. Loading status…</p>}>
					<ActionReceipt
						receipt={create.receipt}
						href={(id) => `/automations/${encodeURIComponent(id)}`}
					/>
				</Suspense>
			)}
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
