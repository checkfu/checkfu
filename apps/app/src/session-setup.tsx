import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { Input } from "@checkfu/ui/input"
import { useState } from "react"
import type * as React from "react"
import { ActionReceipt } from "./action-receipt.tsx"
import { checkfu } from "./api.ts"
import { ModelField } from "./model-field.tsx"
import { useAction, useSubmissionKey } from "./use-action.ts"

function CreateAgent({
	onCreated,
}: {
	readonly onCreated: (id: string) => void
}): React.JSX.Element {
	const [name, setName] = useState("Assistant")
	const [model, setModel] = useState("")
	const key = useSubmissionKey()
	const create = useAction(
		async () => {
			const body = { name: name.trim(), model: { id: model.trim() } }
			const agent = await checkfu.agents.create(body, key.keyFor(body))
			key.settle()
			onCreated(agent.id)
		},
		{ invalidates: [["agents"]] },
	)
	return (
		<form
			className="space-y-3 rounded-lg border p-4"
			onSubmit={(event) => {
				event.preventDefault()
				create.run()
			}}
		>
			<h2 className="text-sm font-medium">Create your first agent</h2>
			<ActionReceipt
				receipt={create.receipt}
				onVisible={async () => {
					if (create.receipt !== undefined) {
						key.settle()
						onCreated(create.receipt.id)
						await create.confirmReceipt()
					}
				}}
			/>
			<fieldset disabled={create.blocked} className="space-y-3">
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
	onCreated,
}: {
	readonly onCreated: (id: string) => void
}): React.JSX.Element {
	const [name, setName] = useState("Workspace")
	const key = useSubmissionKey()
	const create = useAction(
		async () => {
			const body = { name: name.trim() }
			const environment = await checkfu.environments.create(body, key.keyFor(body))
			key.settle()
			onCreated(environment.id)
		},
		{ invalidates: [["environments"]] },
	)
	return (
		<form
			className="space-y-3 rounded-lg border p-4"
			onSubmit={(event) => {
				event.preventDefault()
				create.run()
			}}
		>
			<h2 className="text-sm font-medium">Create your first environment</h2>
			<ActionReceipt
				receipt={create.receipt}
				onVisible={async () => {
					if (create.receipt !== undefined) {
						key.settle()
						onCreated(create.receipt.id)
						await create.confirmReceipt()
					}
				}}
			/>
			<fieldset disabled={create.blocked} className="space-y-3">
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
	onAgentCreated,
	onEnvironmentCreated,
}: {
	readonly agent: boolean
	readonly environment: boolean
	readonly onAgentCreated: (id: string) => void
	readonly onEnvironmentCreated: (id: string) => void
}): React.JSX.Element {
	return (
		<div className="max-w-2xl space-y-4">
			{agent ? <CreateAgent onCreated={onAgentCreated} /> : null}
			{environment ? <CreateEnvironment onCreated={onEnvironmentCreated} /> : null}
		</div>
	)
}
