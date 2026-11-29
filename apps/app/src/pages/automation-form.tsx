import { canonicalProjectJson } from "@checkfu/authoring/project"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { Input, Textarea } from "@checkfu/ui/input"
import { Link } from "@tanstack/react-router"
import { useState } from "react"
import type * as React from "react"
import { errorMessage } from "../api.ts"
import type { AutomationDraft } from "../automation-draft.ts"
import { OptionPicker } from "../option-picker.tsx"
import type { Choices } from "../option-picker.tsx"
import { useAutomationOptions } from "./automation-options.ts"
import { AutomationContextFields } from "./automation-context-fields.tsx"
import { useAutomationContext } from "./automation-context-state.ts"
import { shownMachine } from "./machine-credentials.tsx"

const unavailable = (options: Choices<{ readonly id: string }>) =>
	options.items.length === 0 &&
	options.more === null &&
	!options.pending &&
	options.error === undefined

export function AutomationForm({
	draft,
	onChange,
	submitLabel,
	pending,
	error,
	onSubmit,
	onCancel,
	saved,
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
	readonly retry?: AutomationDraft | undefined
}): React.JSX.Element {
	const { agentOptions, environmentOptions, agent, environment, selectedAgent } =
		useAutomationOptions(retry ?? draft, saved ?? retry)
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
						context: {
							...draft.context,
							machine: shownMachine(draft.context.machine, context.choices.credentials),
						},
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
