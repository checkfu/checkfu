import type { ProviderCredentialId } from "@checkfu/sdk/Schemas"
import { Field } from "@checkfu/ui/field"
import { Select } from "@checkfu/ui/input"
import { queryOptions, useQuery } from "@tanstack/react-query"
import type * as React from "react"
import {
	isProviderCredentialId,
	listProviderCredentials,
	providerNames,
} from "./model-provider-credentials.ts"

const providerCredentials = queryOptions({
	queryKey: ["provider-credentials"],
	queryFn: ({ signal }) => listProviderCredentials(signal),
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
					if (id === "" || isProviderCredentialId(id)) {
						onChange(id === "" ? null : id)
					}
				}}
			>
				<option value="">Deployment credentials</option>
				{missing ? <option value={value}>Unavailable credential</option> : null}
				{keys.map((key) => (
					<option key={key.id} value={key.id}>
						{key.display_name} · {providerNames[key.provider]}
					</option>
				))}
			</Select>
		</Field>
	)
}
