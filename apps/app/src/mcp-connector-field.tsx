import { connectors } from "@checkfu/integrations/connectors"
import type { ConnectorAuth, ConnectorDefinition } from "@checkfu/integrations/connectors"
import { Field } from "@checkfu/ui/field"
import { Select } from "@checkfu/ui/input"
import type * as React from "react"

const entries: ReadonlyArray<readonly [string, ConnectorDefinition]> = Object.entries(connectors)

export const defaultMcpOAuthScopes = (url: string): string =>
	entries.find(([, entry]) => entry.mcp.url === url)?.[1].mcp.oauthDefaultScopes?.join(" ") ?? ""

export function McpConnectorField({
	url,
	auth,
	onChange,
}: {
	readonly url: string
	readonly auth?: ConnectorAuth
	readonly onChange: (id: string, entry?: ConnectorDefinition) => void
}): React.JSX.Element {
	const available =
		auth === undefined ? entries : entries.filter(([, entry]) => entry.mcp.auth.includes(auth))
	const selected = available.find(([, entry]) => entry.mcp.url === url)
	return (
		<Field label="Connector">
			<Select
				value={selected?.[0] ?? ""}
				onChange={(event) => {
					const id = event.currentTarget.value
					onChange(id, available.find(([key]) => key === id)?.[1])
				}}
			>
				<option value="">Custom MCP server</option>
				{available.map(([id, entry]) => (
					<option key={id} value={id}>
						{entry.name}
					</option>
				))}
			</Select>
		</Field>
	)
}
