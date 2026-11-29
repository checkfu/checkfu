import type { JsonSession } from "@checkfu/sdk/client"
import { shortId } from "@checkfu/ui/format"
import { Description, DescriptionList } from "@checkfu/ui/page-header"
import { Link } from "@tanstack/react-router"
import type * as React from "react"

export function SessionBindings({
	session,
}: {
	readonly session: JsonSession
}): React.JSX.Element | null {
	if (session.mcp_server_credentials.length === 0) {
		return null
	}
	return (
		<DescriptionList>
			{session.mcp_server_credentials.map((pair) => (
				<Description key={pair.mcp_server_name} label={`MCP server ${pair.mcp_server_name}`}>
					<span className="font-mono text-xs">
						Credential {shortId(pair.credential_id)}
						{pair.vault_id === undefined ? null : (
							<>
								{" in "}
								<Link
									to="/vaults/$vaultId"
									params={{ vaultId: pair.vault_id }}
									className="hover:underline"
								>
									vault {shortId(pair.vault_id)}
								</Link>
							</>
						)}
					</span>
				</Description>
			))}
		</DescriptionList>
	)
}
