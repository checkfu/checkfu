import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import type { JsonAgent, JsonEnvironment } from "@checkfu/sdk/client"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { Input } from "@checkfu/ui/input"
import { useRef, useState } from "react"
import type * as React from "react"
import { ActionReceipt } from "./action-receipt.tsx"
import { ApiError, checkfu } from "./api.ts"
import { ModelField } from "./model-field.tsx"
import { useAction, useSubmissionKey } from "./use-action.ts"

const styles = stylex.create({
	form: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.lg,
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		padding: space.xl,
	},
	fields: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.lg,
	},
	stack: {
		maxWidth: "42rem",
		display: "flex",
		flexDirection: "column",
		rowGap: space.xl,
	},
})

const refused = (error: unknown): boolean =>
	error instanceof ApiError && [400, 401, 403, 404, 422].includes(error.status)

function CreateAgent({
	onStart,
	onRefused,
	onCreated,
	onUseExisting,
}: {
	readonly onStart: () => void
	readonly onRefused: () => void
	readonly onCreated: (resource: JsonAgent) => void
	readonly onUseExisting: (() => void) | undefined
}): React.JSX.Element {
	const [name, setName] = useState("Assistant")
	const [model, setModel] = useState("")
	const key = useSubmissionKey()
	const choseExisting = useRef(false)
	const create = useAction(
		async () => {
			onStart()
			const body = { name: name.trim(), model: { id: model.trim() } }
			const complete = (agent: JsonAgent) => {
				key.settle()
				if (!choseExisting.current) {
					onCreated(agent)
				}
			}
			try {
				complete(await checkfu.agents.create(body, key.keyFor(body), complete))
			} catch (error) {
				if (refused(error)) {
					onRefused()
				}
				throw error
			}
		},
		{ invalidates: [["agents"]] },
	)
	return (
		<form
			{...stylex.props(styles.form)}
			onSubmit={(event) => {
				event.preventDefault()
				create.run()
			}}
		>
			<h2 {...stylex.props(ui.label)}>Create your first agent</h2>
			<ActionReceipt receipt={create.receipt} onVisible={create.confirmReceipt} />
			{create.receipt === undefined || onUseExisting === undefined ? null : (
				<Button
					type="button"
					variant="outline"
					onClick={() => {
						choseExisting.current = true
						onUseExisting()
					}}
				>
					Use another agent
				</Button>
			)}
			<fieldset disabled={create.blocked} {...stylex.props(styles.fields)}>
				<Field label="Agent name">
					<Input required value={name} onChange={(event) => setName(event.target.value)} />
				</Field>
				<ModelField value={model} onChange={(event) => setModel(event.target.value)} />
				{create.error === undefined ? null : <Callout tone="error">{create.error}</Callout>}
				<Button
					type="submit"
					disabled={create.blocked || name.trim() === "" || model.trim() === ""}
				>
					Create agent
				</Button>
			</fieldset>
		</form>
	)
}

function CreateEnvironment({
	onStart,
	onRefused,
	onCreated,
	onUseExisting,
}: {
	readonly onStart: () => void
	readonly onRefused: () => void
	readonly onCreated: (resource: JsonEnvironment) => void
	readonly onUseExisting: (() => void) | undefined
}): React.JSX.Element {
	const [name, setName] = useState("Workspace")
	const key = useSubmissionKey()
	const choseExisting = useRef(false)
	const create = useAction(
		async () => {
			onStart()
			const body = { name: name.trim() }
			const complete = (environment: JsonEnvironment) => {
				key.settle()
				if (!choseExisting.current) {
					onCreated(environment)
				}
			}
			try {
				complete(await checkfu.environments.create(body, key.keyFor(body), complete))
			} catch (error) {
				if (refused(error)) {
					onRefused()
				}
				throw error
			}
		},
		{ invalidates: [["environments"]] },
	)
	return (
		<form
			{...stylex.props(styles.form)}
			onSubmit={(event) => {
				event.preventDefault()
				create.run()
			}}
		>
			<h2 {...stylex.props(ui.label)}>Create your first environment</h2>
			<ActionReceipt receipt={create.receipt} onVisible={create.confirmReceipt} />
			{create.receipt === undefined || onUseExisting === undefined ? null : (
				<Button
					type="button"
					variant="outline"
					onClick={() => {
						choseExisting.current = true
						onUseExisting()
					}}
				>
					Use another environment
				</Button>
			)}
			<fieldset disabled={create.blocked} {...stylex.props(styles.fields)}>
				<Field label="Environment name">
					<Input required value={name} onChange={(event) => setName(event.target.value)} />
				</Field>
				{create.error === undefined ? null : <Callout tone="error">{create.error}</Callout>}
				<Button type="submit" disabled={create.blocked || name.trim() === ""}>
					Create environment
				</Button>
			</fieldset>
		</form>
	)
}

export function SessionSetup({
	agent,
	environment,
	onStartAgent,
	onStartEnvironment,
	onAgentRefused,
	onEnvironmentRefused,
	onAgentCreated,
	onEnvironmentCreated,
	onUseAgent,
	onUseEnvironment,
}: {
	readonly agent: boolean
	readonly environment: boolean
	readonly onStartAgent: () => void
	readonly onStartEnvironment: () => void
	readonly onAgentRefused: () => void
	readonly onEnvironmentRefused: () => void
	readonly onAgentCreated: (resource: JsonAgent) => void
	readonly onEnvironmentCreated: (resource: JsonEnvironment) => void
	readonly onUseAgent: (() => void) | undefined
	readonly onUseEnvironment: (() => void) | undefined
}): React.JSX.Element {
	return (
		<div {...stylex.props(styles.stack)}>
			{agent ? (
				<CreateAgent
					onStart={onStartAgent}
					onRefused={onAgentRefused}
					onCreated={onAgentCreated}
					onUseExisting={onUseAgent}
				/>
			) : null}
			{environment ? (
				<CreateEnvironment
					onStart={onStartEnvironment}
					onRefused={onEnvironmentRefused}
					onCreated={onEnvironmentCreated}
					onUseExisting={onUseEnvironment}
				/>
			) : null}
		</div>
	)
}
