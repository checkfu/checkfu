import { shortId } from "@checkfu/ui/format"
import { Field } from "@checkfu/ui/field"
import { Input } from "@checkfu/ui/input"
import { Description, DescriptionList } from "@checkfu/ui/page-header"
import type { JsonSession, JsonVault, JsonVaultCredential } from "@checkfu/sdk/client"
import { MAX_MACHINE_CREDENTIALS } from "@checkfu/sdk/Limits"
import { Link } from "@tanstack/react-router"
import type * as React from "react"

export type MachineChoices = Readonly<Record<string, string>>

export const NO_MACHINE_CREDENTIALS: MachineChoices = {}

const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/u

export const envProblem = (name: string): string | undefined =>
	name === "" || ENV_NAME.test(name)
		? undefined
		: "Use capitals, digits and underscores, starting with a letter or underscore."

const forMachine = (credentials: ReadonlyArray<JsonVaultCredential>) =>
	credentials.filter((credential) => credential.auth.scope.match === "prefix")

export const machineCredentialsOf = (
	machine: MachineChoices,
	credentials: ReadonlyArray<JsonVaultCredential>,
) => {
	const available = new Set(forMachine(credentials).map((credential) => credential.id))
	const chosen = Object.entries(machine).flatMap(([credential_id, env]) =>
		available.has(credential_id)
			? [{ credential_id, ...(env.trim() === "" ? {} : { env: env.trim() }) }]
			: [],
	)
	return chosen.length === 0 ? {} : { machine_credentials: chosen }
}

export const hasMachineProblem = (machine: MachineChoices): boolean =>
	Object.values(machine).some((env) => envProblem(env.trim()) !== undefined)

export function MachineCredentialFields({
	credentials,
	vaults,
	machine,
	onMachine,
}: {
	readonly credentials: ReadonlyArray<JsonVaultCredential>
	readonly vaults: ReadonlyArray<JsonVault>
	readonly machine: MachineChoices
	readonly onMachine: (next: MachineChoices) => void
}): React.JSX.Element {
	const full = Object.keys(machine).length >= MAX_MACHINE_CREDENTIALS
	const usable = forMachine(credentials)
	return (
		<fieldset className="space-y-2">
			<legend className="text-control font-medium">Credentials for the machine</legend>
			<p className="text-control text-muted-foreground">
				Requests from the session&apos;s command line tools to a credential&apos;s addresses are
				sent with that credential. The token is added outside the machine and never enters it.
			</p>
			{usable.length === 0 ? (
				<p className="text-control text-muted-foreground">
					{credentials.length === 0
						? "Choose a vault above to list its credentials."
						: "None of these vaults' credentials covers a range of addresses. A machine credential needs a prefix scope; an exact one is for a single MCP server."}
				</p>
			) : (
				usable.map((credential) => {
					const env = machine[credential.id]
					const checked = env !== undefined
					const vault = vaults.find((candidate) => candidate.id === credential.vault_id)
					const problem = env === undefined ? undefined : envProblem(env.trim())
					return (
						<div key={credential.id} className="space-y-1">
							<label className="flex items-center gap-2 text-control">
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
							<p className="pl-6 font-mono text-xs text-muted-foreground">
								{credential.auth.scope.targets.join(", ")}
							</p>
							{checked ? (
								<div className="pl-6">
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
			{full ? (
				<p className="text-control text-muted-foreground">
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
					<span className="font-mono text-xs">
						Credential {shortId(binding.credential_id)}
						{" in "}
						<Link
							to="/vaults/$vaultId"
							params={{ vaultId: binding.vault_id }}
							className="hover:underline"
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
