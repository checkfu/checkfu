import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { Input } from "@checkfu/ui/input"
import { useQuery } from "@tanstack/react-query"
import { useRef, useState } from "react"
import type * as React from "react"
import { useAction } from "./use-action.ts"

const reasons = new Map([
	[
		"client_required",
		"This server requires an OAuth client ID. Enter the client details below and try again.",
	],
	[
		"already_exists",
		"This server already has a credential in this vault. Connect using that credential below.",
	],
	["invalid_server", "Enter a public HTTPS MCP server URL."],
	["unavailable", "This credential is unavailable. Refresh the vault and try again."],
	["changed", "This credential changed while connecting. Try again."],
])

export function McpConnection({
	vaultId,
	credentialId,
	serverUrl = "",
}: {
	readonly vaultId: string
	readonly credentialId?: string
	readonly serverUrl?: string
}): React.JSX.Element {
	const [server, setServer] = useState(serverUrl)
	const [name, setName] = useState("")
	const [scope, setScope] = useState("")
	const [clientId, setClientId] = useState("")
	const [reserved, setReserved] = useState<string | undefined>(credentialId)
	const [advanced, setAdvanced] = useState(false)
	const [callback, setCallback] = useState<string>()
	const [open, setOpen] = useState(false)
	const secret = useRef<HTMLInputElement>(null)
	const status = useQuery({
		queryKey: ["vaults", "oauth", vaultId, credentialId],
		enabled: credentialId !== undefined,
		retry: false,
		queryFn: async () => {
			const query = new URLSearchParams({ vault: vaultId, credential: credentialId ?? "" })
			const response = await fetch(`/connections/status?${query}`, {
				credentials: "same-origin",
				cache: "no-store",
			})
			if (!response.ok) {
				throw new Error("Connection status is unavailable.")
			}
			const body: unknown = await response.json()
			return typeof body === "object" &&
				body !== null &&
				"state" in body &&
				typeof body.state === "string"
				? body.state
				: "unavailable"
		},
	})
	const connect = useAction(async () => {
		const password = secret.current?.value ?? ""
		if (secret.current !== null) {
			secret.current.value = ""
		}
		const response = await fetch("/connections/start", {
			method: "POST",
			credentials: "same-origin",
			redirect: "error",
			body: new URLSearchParams({
				vault_id: vaultId,
				credential_id: reserved ?? "",
				server_url: server.trim(),
				display_name: name.trim(),
				scope: scope.trim(),
				client_id: clientId.trim(),
				client_secret: password,
			}),
		})
		if (response.status === 401) {
			throw new Error("Sign in to the dashboard and try again.")
		}
		if (response.status !== 200 && response.status !== 409) {
			throw new Error("The connection could not be started. Try again.")
		}
		const result: unknown = await response.json()
		if (typeof result !== "object" || result === null || !("type" in result)) {
			throw new Error("The connection could not be started. Try again.")
		}
		if ("credential_id" in result && typeof result.credential_id === "string") {
			setReserved(result.credential_id)
		}
		if (result.type === "redirect" && "url" in result && typeof result.url === "string") {
			window.location.assign(result.url)
			return
		}
		const reason =
			"reason" in result && typeof result.reason === "string" ? result.reason : "failed"
		if (reason === "client_required") {
			setAdvanced(true)
			if ("redirect_uri" in result && typeof result.redirect_uri === "string") {
				setCallback(result.redirect_uri)
			}
		}
		throw new Error(
			reasons.get(reason) ??
				"The server could not be connected. Check the URL and client details, then try again.",
		)
	})
	const label =
		status.data === "connected" || status.data === "refreshing" ? "Reconnect" : "Connect with OAuth"
	return (
		<div className="space-y-3 text-left">
			<div className="flex items-center gap-2">
				{status.data === "connected" || status.data === "refreshing" ? (
					<span className="text-xs text-muted-foreground">Connected</span>
				) : null}
				{status.data === "authorizing" ? (
					<span className="text-xs text-muted-foreground">Awaiting sign-in</span>
				) : null}
				{status.data === "reconnect" ? (
					<span className="text-xs text-muted-foreground">Sign-in required</span>
				) : null}
				<Button type="button" variant="ghost" size="sm" onClick={() => setOpen(!open)}>
					{credentialId === undefined ? "Connect an MCP server" : label}
				</Button>
			</div>
			{open ? (
				<form
					className="max-w-lg space-y-3 rounded-lg border p-4"
					onSubmit={(event) => {
						event.preventDefault()
						connect.run()
					}}
				>
					<p className="text-sm text-muted-foreground">
						Sign in with the server to let sessions use its tools. Credentials are saved privately
						in this vault.
					</p>
					<Field label="Server URL">
						<Input
							type="url"
							required
							value={server}
							disabled={credentialId !== undefined || reserved !== undefined}
							onChange={(event) => setServer(event.target.value)}
							placeholder="https://tools.example.com/mcp"
						/>
					</Field>
					{credentialId === undefined ? (
						<Field label="Connection name">
							<Input
								value={name}
								onChange={(event) => setName(event.target.value)}
								placeholder="Optional"
							/>
						</Field>
					) : null}
					<details open={advanced} onToggle={(event) => setAdvanced(event.currentTarget.open)}>
						<summary className="cursor-pointer text-sm">Advanced OAuth settings</summary>
						<div className="mt-3 space-y-3">
							<Field label="Scopes">
								<Input
									value={scope}
									onChange={(event) => setScope(event.target.value)}
									placeholder="Use the server’s default scopes"
								/>
							</Field>
							{callback === undefined ? null : (
								<Field label="Redirect URI">
									<Input
										readOnly
										value={callback}
										onFocus={(event) => event.currentTarget.select()}
									/>
								</Field>
							)}
							<Field label="OAuth client ID">
								<Input
									value={clientId}
									onChange={(event) => setClientId(event.target.value)}
									autoComplete="off"
								/>
							</Field>
							<Field label="OAuth client secret">
								<Input ref={secret} type="password" autoComplete="new-password" />
							</Field>
							<p className="text-xs text-muted-foreground">
								Most servers configure the client automatically. Try connecting first to discover
								any registration requirements.
							</p>
						</div>
					</details>
					{connect.error === undefined ? null : <Callout tone="error">{connect.error}</Callout>}
					<Button type="submit" disabled={connect.pending}>
						{connect.pending ? "Connecting…" : "Continue to sign in"}
					</Button>
				</form>
			) : null}
		</div>
	)
}
