import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { vaultQuery } from "./queries.ts"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { Input } from "@checkfu/ui/input"
import { useQuery } from "@tanstack/react-query"
import { useRef, useState } from "react"
import type * as React from "react"
import { defaultMcpOAuthScopes, McpConnectorField } from "./mcp-connector-field.tsx"
import { useAction } from "./use-action.ts"

const styles = stylex.create({
	stack: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.lg,
		textAlign: "left",
	},
	row: {
		display: "flex",
		alignItems: "center",
		gap: space.md,
	},
	form: {
		maxWidth: "32rem",
		display: "flex",
		flexDirection: "column",
		rowGap: space.lg,
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		padding: space.xl,
	},
	summary: {
		cursor: "pointer",
		fontSize: font.sm,
		lineHeight: "1.25rem",
	},
	oauthFields: {
		marginTop: space.lg,
		display: "flex",
		flexDirection: "column",
		rowGap: space.lg,
	},
})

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

const statusLabels = new Map([
	["connected", "Connected"],
	["refreshing", "Connected"],
	["authorizing", "Awaiting sign-in"],
	["reconnect", "Sign-in required"],
])
const loadStatus = async (vault: string, credential: string): Promise<string> => {
	const query = new URLSearchParams({ vault, credential })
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
}
const startConnection = async (body: URLSearchParams) => {
	const response = await fetch("/connections/start", {
		method: "POST",
		credentials: "same-origin",
		redirect: "error",
		body,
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
	const credential =
		"credential_id" in result && typeof result.credential_id === "string"
			? result.credential_id
			: undefined
	if (result.type === "redirect" && "url" in result && typeof result.url === "string") {
		return { type: "redirect" as const, url: result.url, credential }
	}
	return {
		type: "refused" as const,
		credential,
		reason: "reason" in result && typeof result.reason === "string" ? result.reason : "failed",
		redirect:
			"redirect_uri" in result && typeof result.redirect_uri === "string"
				? result.redirect_uri
				: undefined,
	}
}

export function McpConnection({
	vaultId,
	credentialId,
	serverUrl = "",
}: {
	readonly vaultId: string
	readonly credentialId?: string
	readonly serverUrl?: string
}): React.JSX.Element {
	return (
		<Connection
			key={`${vaultId}:${credentialId ?? "new"}:${serverUrl}`}
			vaultId={vaultId}
			credentialId={credentialId}
			serverUrl={serverUrl}
		/>
	)
}

function Connection({
	vaultId,
	credentialId,
	serverUrl,
}: {
	readonly vaultId: string
	readonly credentialId: string | undefined
	readonly serverUrl: string
}): React.JSX.Element {
	const [open, setOpen] = useState(false)
	const [reserved, setReserved] = useState<{ readonly id: string; readonly server: string }>()
	const status = useQuery({
		queryKey: ["vaults", "oauth", vaultId, credentialId],
		enabled: credentialId !== undefined,
		retry: false,
		queryFn: () => loadStatus(vaultId, credentialId ?? ""),
	})
	const label =
		status.data === "connected" || status.data === "refreshing" ? "Reconnect" : "Connect with OAuth"
	const description = statusLabels.get(status.data ?? "")
	return (
		<div {...stylex.props(styles.stack)}>
			<div {...stylex.props(styles.row)}>
				{description === undefined ? null : (
					<span {...stylex.props(ui.caption)}>{description}</span>
				)}
				<Button type="button" variant="ghost" size="sm" onClick={() => setOpen(!open)}>
					{credentialId === undefined ? "Connect an MCP server" : label}
				</Button>
			</div>
			{open ? (
				<ConnectionForm
					vaultId={vaultId}
					credentialId={credentialId ?? reserved?.id}
					serverUrl={reserved?.server ?? serverUrl}
					newCredential={credentialId === undefined}
					onReserve={(id, server) => setReserved({ id, server })}
				/>
			) : null}
		</div>
	)
}

function ConnectionForm({
	vaultId,
	credentialId,
	serverUrl,
	newCredential,
	onReserve,
}: {
	readonly vaultId: string
	readonly credentialId: string | undefined
	readonly serverUrl: string
	readonly newCredential: boolean
	readonly onReserve: (id: string, server: string) => void
}): React.JSX.Element {
	const [server, setServer] = useState("")
	const [catalogUrl, setCatalogUrl] = useState<string>()
	const [name, setName] = useState("")
	const [scope, setScope] = useState("")
	const [clientId, setClientId] = useState("")
	const [advanced, setAdvanced] = useState(false)
	const [callback, setCallback] = useState<string>()
	const form = useRef<HTMLFormElement>(null)
	const secret = useRef<HTMLInputElement>(null)
	const target = credentialId === undefined ? (catalogUrl ?? server.trim()) : serverUrl
	const defaultScope = defaultMcpOAuthScopes(target)
	const connect = useAction(
		async () => {
			const submittedForm = form.current
			if (submittedForm === null) {
				return
			}
			const password = secret.current?.value ?? ""
			if (secret.current !== null) {
				secret.current.value = ""
			}
			const result = await startConnection(
				new URLSearchParams({
					vault_id: vaultId,
					credential_id: credentialId ?? "",
					server_url: target,
					display_name: name.trim(),
					scope: scope.trim() || defaultScope,
					client_id: clientId.trim(),
					client_secret: password,
				}),
			)
			if (form.current === submittedForm) {
				if (result.credential !== undefined) {
					onReserve(result.credential, target)
				}
				if (result.type === "redirect") {
					window.location.assign(result.url)
					return
				}
				if (result.reason === "client_required") {
					setAdvanced(true)
					setCallback(result.redirect)
				}
				throw new Error(
					reasons.get(result.reason) ??
						"The server could not be connected. Check the URL and client details, then try again.",
				)
			}
		},
		{ invalidates: [["vaults", "credentials", vaultId], vaultQuery(vaultId).queryKey] },
	)
	return (
		<form
			ref={form}
			{...stylex.props(styles.form)}
			onSubmit={(event) => {
				event.preventDefault()
				connect.run()
			}}
		>
			<fieldset disabled={connect.pending} {...stylex.props(ui.shrinkable, styles.stack)}>
				<p {...stylex.props(ui.hint)}>
					Sign in with the server to let sessions use its tools. Credentials are saved privately in
					this vault.
				</p>
				{credentialId === undefined ? (
					<McpConnectorField
						url={catalogUrl ?? ""}
						auth="oauth"
						onChange={(_, entry) => {
							setCatalogUrl(entry?.mcp.url)
							setName(entry?.name ?? "")
							setScope("")
							setClientId("")
							setAdvanced(false)
							setCallback(undefined)
							if (secret.current !== null) {
								secret.current.value = ""
							}
						}}
					/>
				) : null}
				<Field label="Server URL">
					<Input
						type="url"
						required
						value={credentialId === undefined ? (catalogUrl ?? server) : serverUrl}
						disabled={credentialId !== undefined}
						readOnly={catalogUrl !== undefined && credentialId === undefined}
						onChange={(event) => setServer(event.target.value)}
						placeholder="https://tools.example.com/mcp"
					/>
				</Field>
				{newCredential ? (
					<Field label="Connection name">
						<Input
							value={name}
							onChange={(event) => setName(event.target.value)}
							placeholder="Optional"
						/>
					</Field>
				) : null}
				<details open={advanced} onToggle={(event) => setAdvanced(event.currentTarget.open)}>
					<summary {...stylex.props(styles.summary)}>Advanced OAuth settings</summary>
					<div {...stylex.props(styles.oauthFields)}>
						<Field label="Scopes">
							<Input
								value={scope}
								onChange={(event) => setScope(event.target.value)}
								placeholder={defaultScope || "Use the server’s default scopes"}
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
						<p {...stylex.props(ui.caption)}>
							Most servers configure the client automatically. Try connecting first to discover any
							registration requirements.
						</p>
					</div>
				</details>
				{connect.error === undefined ? null : <Callout tone="error">{connect.error}</Callout>}
				<Button type="submit" disabled={connect.pending}>
					{connect.pending ? "Connecting…" : "Continue to sign in"}
				</Button>
			</fieldset>
		</form>
	)
}
