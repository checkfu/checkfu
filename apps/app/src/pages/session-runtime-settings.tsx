import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import { font, space } from "@checkfu/ui/tokens.stylex"
import type { JsonSession } from "@checkfu/sdk/client"
import { AGENT_HARNESSES, isAgentHarness } from "@checkfu/sdk/AgentInput"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { Input, Select } from "@checkfu/ui/input"
import { useState } from "react"
import { checkfu } from "../api.ts"
import { harnessLabels } from "../harness-labels.ts"
import { ModelField } from "../model-field.tsx"
import { useAction } from "../use-action.ts"

const styles = stylex.create({
	details: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.lg,
	},
	summary: {
		cursor: "pointer",
		fontSize: font.sm,
		lineHeight: "1.25rem",
		fontWeight: 500,
	},
})

export function SessionRuntimeControl({
	session,
	available,
}: {
	readonly session: JsonSession
	readonly available: boolean
}) {
	const { harness, model } = session.runtime ?? session.agent
	if (session.archived_at !== null || session.status === "terminated" || !isAgentHarness(harness)) {
		return null
	}
	return (
		<SessionRuntimeSettings
			key={`${harness}/${model.id}`}
			sessionId={session.id}
			harness={harness}
			model={model.id}
			available={available}
		/>
	)
}

function SessionRuntimeSettings({
	sessionId,
	harness,
	model,
	available,
}: {
	readonly sessionId: string
	readonly harness: AgentHarness
	readonly model: string
	readonly available: boolean
}) {
	const [draft, setDraft] = useState({ harness, model })
	const select = useAction(
		async () =>
			checkfu.sessions.selectRuntime(sessionId, {
				harness: draft.harness,
				model: draft.model.trim(),
			}),
		{ invalidates: [["sessions", "one", sessionId]] },
	)
	const changed = draft.harness !== harness || draft.model.trim() !== model
	return (
		<details {...stylex.props(styles.details)}>
			<summary {...stylex.props(styles.summary)}>Change harness or model</summary>
			<form
				{...stylex.props(styles.details)}
				onSubmit={(event) => {
					event.preventDefault()
					if (available && changed && draft.model.trim() !== "") {
						select.run()
					}
				}}
			>
				<fieldset {...stylex.props(styles.details)} disabled={select.pending || !available}>
					<Field label="Harness">
						<Select
							value={draft.harness}
							onChange={(event) => {
								const next = event.currentTarget.value
								if (isAgentHarness(next)) {
									setDraft({ harness: next, model: next === harness ? model : "" })
								}
							}}
						>
							{AGENT_HARNESSES.map((value) => (
								<option key={value} value={value}>
									{harnessLabels[value]}
								</option>
							))}
						</Select>
					</Field>
					{draft.harness === "custom" ? (
						<Field label="Model">
							<Input
								required
								value={draft.model}
								onChange={(event) => setDraft({ ...draft, model: event.target.value })}
							/>
						</Field>
					) : (
						<ModelField
							key={draft.harness}
							harness={draft.harness}
							value={draft.model}
							onChange={(event) => setDraft({ ...draft, model: event.target.value })}
						/>
					)}
					<Button type="submit" size="sm" disabled={!changed || draft.model.trim() === ""}>
						Use for future turns
					</Button>
				</fieldset>
				{available ? null : (
					<p {...stylex.props(ui.hint)}>Finish the current turn before changing its runtime.</p>
				)}
				{select.error === undefined ? null : <Callout tone="error">{select.error}</Callout>}
			</form>
		</details>
	)
}
