import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import type {
	ProviderCredential,
	ProviderCredentialId,
	ProviderCredentialProvider,
} from "@checkfu/sdk/Schemas"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { Input, Select } from "@checkfu/ui/input"
import { queryOptions, useQuery } from "@tanstack/react-query"
import type * as React from "react"
import { useRef, useState } from "react"
import { Confirm } from "./confirm.tsx"
import { useAction } from "./use-action.ts"

const styles = stylex.create({
	panel: {
		maxWidth: "42rem",
		display: "flex",
		flexDirection: "column",
		rowGap: space.xl,
	},
	title: { fontWeight: 600 },
	card: {
		borderRadius: radius.lg,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
	},
	credential: {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
		gap: space.lg,
		paddingInline: space.xl,
		paddingBlock: space.md,
	},
	form: { padding: space.xl },
	fields: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.lg,
	},
})

const names = {
	openai: "OpenAI",
	anthropic: "Anthropic",
	openrouter: "OpenRouter",
} as const

const isId = (value: string): value is ProviderCredentialId => /^pcrd_[0-9a-f]{32}$/u.test(value)
const isProvider = (value: string): value is ProviderCredentialProvider =>
	Object.hasOwn(names, value)
type CredentialChoice = Pick<ProviderCredential, "id" | "provider" | "display_name">

function isCredentialChoice(entry: unknown): entry is CredentialChoice {
	return (
		typeof entry === "object" &&
		entry !== null &&
		"id" in entry &&
		typeof entry.id === "string" &&
		isId(entry.id) &&
		"provider" in entry &&
		typeof entry.provider === "string" &&
		isProvider(entry.provider) &&
		"display_name" in entry &&
		typeof entry.display_name === "string"
	)
}
const path = "/v1/provider_credentials"

const providerCredentials = queryOptions({
	queryKey: ["provider-credentials"],
	queryFn: async ({ signal }) => {
		const response = await fetch(path, {
			signal,
			mode: "same-origin",
			redirect: "error",
			cache: "no-store",
		})
		if (!response.ok) {
			throw new Error("Provider credentials could not be loaded.")
		}
		const body: unknown = await response.json()
		if (
			typeof body !== "object" ||
			body === null ||
			!("data" in body) ||
			!Array.isArray(body.data) ||
			!body.data.every(isCredentialChoice)
		) {
			throw new Error("The provider credential list is invalid.")
		}
		return body.data.map(({ id, provider, display_name }) => ({ id, provider, display_name }))
	},
	retry: false,
})

export function ModelCredentialField({
	value,
	onChange,
}: {
	readonly value?: ProviderCredentialId | null
	readonly onChange: (id: ProviderCredentialId | null) => void
}): React.JSX.Element {
	const list = useQuery(providerCredentials)
	const keys = list.data ?? []
	const missing = value !== undefined && value !== null && !keys.some((key) => key.id === value)
	return (
		<Field
			label="Model credential"
			description={
				list.isError
					? "Provider credentials could not be loaded."
					: "Select a key for the model’s provider. Manage keys under Vaults."
			}
		>
			<Select
				value={value ?? ""}
				onChange={(event) => {
					const id = event.currentTarget.value
					if (id === "" || isId(id)) {
						onChange(id === "" ? null : id)
					}
				}}
			>
				<option value="">Deployment credentials</option>
				{missing ? <option value={value}>Unavailable credential</option> : null}
				{keys.map((key) => (
					<option key={key.id} value={key.id}>
						{key.display_name} · {names[key.provider]}
					</option>
				))}
			</Select>
		</Field>
	)
}

export function ProviderCredentialsPanel(): React.JSX.Element {
	const list = useQuery(providerCredentials)
	const [provider, setProvider] = useState<ProviderCredentialProvider>("openai")
	const [name, setName] = useState("")
	const [confirming, setConfirming] = useState<CredentialChoice | null>(null)
	const input = useRef<HTMLInputElement>(null)
	const attempt = useRef<string | undefined>(undefined)

	const save = useAction(
		async () => {
			const key = input.current?.value ?? ""
			const id = (attempt.current ??= `pcrd_${crypto.randomUUID().replaceAll("-", "")}`)
			const response = await fetch(`${path}/${id}`, {
				method: "PUT",
				mode: "same-origin",
				redirect: "error",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ provider, display_name: name.trim(), key }),
			})
			if (!response.ok) {
				throw new Error(
					response.status === 409
						? "This credential was already saved or revoked. Refresh the list before trying again."
						: "Could not add the credential. Check the key and try again.",
				)
			}
		},
		{
			invalidates: [providerCredentials.queryKey],
			then: () => {
				if (input.current !== null) {
					input.current.value = ""
				}
				attempt.current = undefined
				setName("")
			},
		},
	)
	const revoke = useAction(
		async (id: ProviderCredentialId) => {
			const response = await fetch(`${path}/${id}`, {
				method: "DELETE",
				mode: "same-origin",
				redirect: "error",
			})
			if (!response.ok) {
				throw new Error("Could not revoke the credential.")
			}
		},
		{
			invalidates: [providerCredentials.queryKey],
			then: () => setConfirming(null),
		},
	)

	return (
		<section {...stylex.props(styles.panel)} aria-labelledby="provider-credentials">
			<h2 id="provider-credentials" {...stylex.props(ui.label, styles.title)}>
				Model provider credentials
			</h2>
			{list.isError ? (
				<Callout tone="error">Provider credentials could not be loaded.</Callout>
			) : null}
			{list.isPending ? <p {...stylex.props(ui.hint)}>Loading credentials…</p> : null}
			{list.data?.length === 0 ? <p {...stylex.props(ui.hint)}>No model credentials yet.</p> : null}
			{list.data?.map((key) => (
				<div key={key.id} {...stylex.props(styles.card, styles.credential)}>
					<div>
						<div {...stylex.props(ui.label)}>{key.display_name}</div>
						<div {...stylex.props(ui.caption)}>{names[key.provider]}</div>
					</div>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						aria-label={`Revoke ${key.display_name}`}
						onClick={() => setConfirming(key)}
					>
						Revoke
					</Button>
				</div>
			))}
			{confirming === null ? null : (
				<Confirm
					label="Revoke credential"
					pending={revoke.pending}
					onConfirm={() => revoke.run(confirming.id)}
					onCancel={() => setConfirming(null)}
				>
					Revoke {confirming.display_name}? Agents using it will need a different credential.
				</Confirm>
			)}
			{revoke.error === undefined ? null : <Callout tone="error">{revoke.error}</Callout>}
			<form
				{...stylex.props(styles.card, styles.form)}
				onSubmit={(event) => {
					event.preventDefault()
					save.run()
				}}
			>
				<fieldset disabled={save.blocked} {...stylex.props(ui.shrinkable, styles.fields)}>
					<Field label="Provider">
						<Select
							value={provider}
							onChange={(event) => {
								const value = event.currentTarget.value
								if (isProvider(value)) {
									attempt.current = undefined
									setProvider(value)
								}
							}}
						>
							{Object.entries(names).map(([id, label]) => (
								<option key={id} value={id}>
									{label}
								</option>
							))}
						</Select>
					</Field>
					<Field label="Credential name">
						<Input
							value={name}
							required
							maxLength={255}
							onChange={(event) => {
								attempt.current = undefined
								setName(event.currentTarget.value)
							}}
						/>
					</Field>
					<Field label="API key">
						<Input
							ref={input}
							type="password"
							autoComplete="new-password"
							spellCheck={false}
							required
							onInput={() => {
								attempt.current = undefined
							}}
						/>
					</Field>
					{save.error === undefined ? null : <Callout tone="error">{save.error}</Callout>}
					<Button type="submit" size="sm" disabled={name.trim() === ""}>
						{save.pending ? "Saving…" : "Add credential"}
					</Button>
				</fieldset>
			</form>
		</section>
	)
}
