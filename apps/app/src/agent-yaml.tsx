import { sourceStyles as styles } from "./agent-styles.ts"
import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import type { CreateAgentBody } from "@checkfu/sdk/Api"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { CopyButton } from "@checkfu/ui/copy-button"
import { Field } from "@checkfu/ui/field"
import { Textarea } from "@checkfu/ui/input"
import { useState } from "react"
import type { ReactNode } from "react"
import { loadAgentSource } from "./agent-source.ts"
import type { AgentSourceCodec, AgentSourceReading } from "./agent-source.ts"
import { useAction } from "./use-action.ts"

export function AgentModeControl({
	showYaml,
	setShowYaml,
	formLabel,
	disabled,
	disableForm,
}: {
	readonly showYaml: boolean
	readonly setShowYaml: (show: boolean) => void
	readonly formLabel: "Form" | "Details"
	readonly disabled?: boolean
	readonly disableForm?: boolean
}) {
	return (
		<div role="group" aria-label="Agent configuration view" {...stylex.props(styles.row)}>
			<Button
				size="sm"
				variant={showYaml ? "ghost" : "outline"}
				disabled={disabled || disableForm}
				aria-pressed={!showYaml}
				onClick={() => setShowYaml(false)}
			>
				{formLabel}
			</Button>
			<Button
				size="sm"
				variant={showYaml ? "outline" : "ghost"}
				disabled={disabled}
				aria-pressed={showYaml}
				onClick={() => setShowYaml(true)}
			>
				YAML
			</Button>
		</div>
	)
}

export function AgentSourceFields({
	text,
	reading,
	touched,
	onChange,
}: {
	readonly text: string
	readonly reading: AgentSourceReading
	readonly touched: boolean
	readonly onChange: (text: string) => void
}) {
	const error = touched ? reading.error : undefined
	return (
		<Field
			label="Agent definition"
			description="Paste YAML, JSON, or Markdown with YAML frontmatter. The same definition works with checkfu apply."
			error={
				error === undefined ? undefined : <span {...stylex.props(ui.preserveLines)}>{error}</span>
			}
		>
			<Textarea
				value={text}
				onChange={(event) => onChange(event.target.value)}
				aria-invalid={error !== undefined}
				spellCheck={false}
				autoCapitalize="off"
				rows={12}
				xstyle={styles.editor}
			/>
		</Field>
	)
}

export function AgentConfigurationView({
	agent,
	children,
}: {
	readonly agent: CreateAgentBody
	readonly children: ReactNode
}) {
	const [showYaml, setShowYaml] = useState(false)
	const [codec, setCodec] = useState<AgentSourceCodec>()
	const load = useAction(loadAgentSource, { then: setCodec })
	const text = showYaml ? codec?.agentDefinitionYaml(agent) : undefined
	return (
		<div {...stylex.props(styles.stack)}>
			<AgentModeControl
				formLabel="Details"
				showYaml={showYaml}
				setShowYaml={(show) => {
					setShowYaml(show)
					if (show && codec === undefined && !load.pending) {
						load.run()
					}
				}}
			/>
			{showYaml ? (
				<section aria-label="Agent YAML" {...stylex.props(styles.section)}>
					{load.error === undefined ? null : <Callout tone="error">{load.error}</Callout>}
					{text === undefined ? (
						load.pending ? (
							<p role="status" {...stylex.props(styles.description)}>
								Loading YAML…
							</p>
						) : null
					) : (
						<>
							<div {...stylex.props(styles.toolbar)}>
								<span {...stylex.props(ui.label)}>Agent definition</span>
								<CopyButton value={text} label="Copy agent YAML" />
							</div>
							<pre {...stylex.props(styles.preview)}>
								<code>{text}</code>
							</pre>
						</>
					)}
				</section>
			) : (
				<div {...stylex.props(styles.visualEditor)}>{children}</div>
			)}
		</div>
	)
}
