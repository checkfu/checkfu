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

function CreateAgent(): React.JSX.Element {
	const [name, setName] = useState("Assistant")
	const [model, setModel] = useState("")
	const key = useSubmissionKey()
	const create = useAction(
		async () => {
			const body = { name: name.trim(), model: { id: model.trim() } }
			await checkfu.agents.create(body, key.keyFor(body))
			key.settle()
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
			<ActionReceipt receipt={create.receipt} onVisible={create.confirmReceipt} />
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

function CreateEnvironment(): React.JSX.Element {
	const [name, setName] = useState("Workspace")
	const key = useSubmissionKey()
	const create = useAction(
		async () => {
			const body = { name: name.trim() }
			await checkfu.environments.create(body, key.keyFor(body))
			key.settle()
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
			<ActionReceipt receipt={create.receipt} onVisible={create.confirmReceipt} />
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
}: {
	readonly agent: boolean
	readonly environment: boolean
}): React.JSX.Element {
	return (
		<div className="max-w-2xl space-y-4">
			{agent ? <CreateAgent /> : null}
			{environment ? <CreateEnvironment /> : null}
		</div>
	)
}
