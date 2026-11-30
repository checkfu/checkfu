import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import { color, font, space } from "@checkfu/ui/tokens.stylex"
import { shortId } from "@checkfu/ui/format"
import { Field } from "@checkfu/ui/field"
import { Input } from "@checkfu/ui/input"
import { Description, DescriptionList } from "@checkfu/ui/page-header"
import type { JsonSession, JsonVault, JsonVaultCredential } from "@checkfu/sdk/client"
import { MAX_MACHINE_CREDENTIALS } from "@checkfu/sdk/Limits"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Link } from "@tanstack/react-router"
import type * as React from "react"

import { forMachine, goneMachine, problemsOf, shownMachine } from "./session-machine-choices.ts"
import type { MachineChoices } from "./session-machine-choices.ts"

const styles = stylex.create({
	fields: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.md,
	},
	sectionTitle: {
		fontSize: font.control,
		fontWeight: 500,
	},
	stack: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.xs,
	},
	row: {
		display: "flex",
		alignItems: "center",
		gap: space.md,
		fontSize: font.control,
	},
	description: {
		paddingLeft: space.xxl,
		fontFamily: font.mono,
		fontSize: font.xs,
		lineHeight: "1rem",
		color: color.mutedText,
	},
	body: {
		paddingLeft: space.xxl,
	},
})

export function MachineCredentialFields({
	credentials,
	vaults,
	machine,
	onMachine,
	checking = false,
	requireAvailable = false,
}: {
	readonly credentials: ReadonlyArray<JsonVaultCredential>
	readonly vaults: ReadonlyArray<JsonVault>
	readonly machine: MachineChoices
	readonly onMachine: (next: MachineChoices) => void
	readonly checking?: boolean
	readonly requireAvailable?: boolean
}): React.JSX.Element {
	const shown = shownMachine(machine, credentials)
	const full = Object.keys(shown).length >= MAX_MACHINE_CREDENTIALS
	const usable = forMachine(credentials)
	const problems = problemsOf(shown)
	const without = (id: string): MachineChoices =>
		Object.fromEntries(Object.entries(machine).filter(([chosen]) => chosen !== id))
	return (
		<fieldset {...stylex.props(styles.fields)}>
			<legend {...stylex.props(styles.sectionTitle)}>Credentials for the machine</legend>
			<p {...stylex.props(ui.controlHint)}>
				Requests from the session&apos;s command line tools to a credential&apos;s addresses are
				sent with that credential. The token is added outside the machine and never enters it.
			</p>
			{usable.length === 0 ? (
				<p {...stylex.props(ui.controlHint)}>
					{credentials.length === 0
						? "Choose a vault above to list its credentials."
						: "None of these vaults' credentials covers a range of addresses. A machine credential needs a prefix scope; an exact one is for a single MCP server."}
				</p>
			) : (
				usable.map((credential) => {
					const env = machine[credential.id]
					const checked = env !== undefined
					const vault = vaults.find((candidate) => candidate.id === credential.vault_id)
					const problem = problems[credential.id]
					return (
						<div key={credential.id} {...stylex.props(styles.stack)}>
							<label {...stylex.props(styles.row)}>
								<input
									type="checkbox"
									checked={checked}
									disabled={full && !checked}
									onChange={(event) => {
										const { [credential.id]: _, ...rest } = machine
										onMachine(event.target.checked ? { ...machine, [credential.id]: "" } : rest)
									}}
								/>
								<span>
									{credential.display_name ?? "Credential"} ·{" "}
									{vault?.display_name ?? shortId(credential.vault_id)} · {shortId(credential.id)}
								</span>
							</label>
							<p {...stylex.props(styles.description)}>
								{credential.auth.scope.targets.join(", ")}
							</p>
							{checked ? (
								<div {...stylex.props(styles.body)}>
									<Field
										label="Variable for command line tools (optional)"
										description="Set on the machine to a placeholder, never the token, for tools that need a token variable such as GH_TOKEN."
										error={problem}
									>
										<Input
											value={env}
											placeholder="GH_TOKEN"
											onChange={(event) =>
												onMachine({ ...machine, [credential.id]: event.target.value })
											}
										/>
									</Field>
								</div>
							) : null}
						</div>
					)
				})
			)}
			{checking
				? null
				: goneMachine(machine, credentials).map((id) => (
						<Callout key={id} tone="error">
							Credential {shortId(id)} is unavailable in the selected vaults.{" "}
							{requireAvailable
								? "Select its vault or remove the credential."
								: "It won't be sent."}
							<Button
								type="button"
								size="sm"
								variant="ghost"
								onClick={() => onMachine(without(id))}
							>
								Remove credential
							</Button>
						</Callout>
					))}
			{full ? (
				<p {...stylex.props(ui.controlHint)}>
					A session&apos;s machine takes at most {MAX_MACHINE_CREDENTIALS} credentials.
				</p>
			) : null}
		</fieldset>
	)
}

export function SessionMachineCredentials({
	session,
}: {
	readonly session: JsonSession
}): React.JSX.Element | null {
	if (session.machine_credentials.length === 0) {
		return null
	}
	return (
		<DescriptionList>
			{session.machine_credentials.map((binding) => (
				<Description key={binding.credential_id} label="Machine credential">
					<span {...stylex.props(ui.codeSmall)}>
						Credential {shortId(binding.credential_id)}
						{" in "}
						<Link
							to="/vaults/$vaultId"
							params={{ vaultId: binding.vault_id }}
							{...stylex.props(ui.link)}
						>
							vault {shortId(binding.vault_id)}
						</Link>
						{binding.env === null ? null : <> · ${binding.env}</>}
					</span>
				</Description>
			))}
		</DescriptionList>
	)
}
