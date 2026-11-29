import { shortId } from "@checkfu/ui/format"
import { Field } from "@checkfu/ui/field"
import { Input } from "@checkfu/ui/input"
import { Description, DescriptionList } from "@checkfu/ui/page-header"
import type { JsonSession, JsonVault, JsonVaultCredential } from "@checkfu/sdk/client"
import { MAX_MACHINE_CREDENTIALS } from "@checkfu/sdk/Limits"
import {
	MACHINE_ENV_NAME,
	MAX_MACHINE_CREDENTIAL_ENV_LENGTH,
	isReservedMachineEnv,
} from "@checkfu/sdk/MachineCredentialEnv"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Link } from "@tanstack/react-router"
import type * as React from "react"

export type MachineChoices = Readonly<Record<string, string>>

export const NO_MACHINE_CREDENTIALS: MachineChoices = {}

export const envProblem = (name: string): string | undefined => {
	if (name === "") {
		return undefined
	}
	if (name.length > MAX_MACHINE_CREDENTIAL_ENV_LENGTH) {
		return `Use at most ${MAX_MACHINE_CREDENTIAL_ENV_LENGTH} characters.`
	}
	if (!MACHINE_ENV_NAME.test(name)) {
		return "Use capitals, digits and underscores, starting with a letter or underscore."
	}
	return isReservedMachineEnv(name)
		? `${name} is set by the machine itself. Choose another name.`
		: undefined
}

const forMachine = (credentials: ReadonlyArray<JsonVaultCredential>) =>
	credentials.filter((credential) => credential.auth.scope.match === "prefix")

export const machineCredentialsInVaults = (
	credentials: ReadonlyArray<JsonVaultCredential>,
	vaultIds: ReadonlyArray<string>,
) => credentials.filter((credential) => vaultIds.includes(credential.vault_id))

export const shownMachine = (
	machine: MachineChoices,
	credentials: ReadonlyArray<JsonVaultCredential>,
): MachineChoices => {
	const available = new Set(forMachine(credentials).map((credential) => credential.id))
	return Object.fromEntries(Object.entries(machine).filter(([id]) => available.has(id)))
}

export const goneMachine = (
	machine: MachineChoices,
	credentials: ReadonlyArray<JsonVaultCredential>,
): ReadonlyArray<string> => {
	const shown = shownMachine(machine, credentials)
	return Object.keys(machine).filter((id) => !(id in shown))
}

const problemsOf = (machine: MachineChoices): Readonly<Record<string, string | undefined>> => {
	const names = Object.values(machine).map((env) => env.trim())
	return Object.fromEntries(
		Object.entries(machine).map(([id, env]) => {
			const name = env.trim()
			const twice = name !== "" && names.filter((other) => other === name).length > 1
			return [
				id,
				envProblem(name) ?? (twice ? `${name} is set for another credential.` : undefined),
			]
		}),
	)
}

export const machineCredentialsOf = (
	machine: MachineChoices,
	credentials: ReadonlyArray<JsonVaultCredential>,
) => {
	const chosen = Object.entries(shownMachine(machine, credentials)).map(([credential_id, env]) => ({
		credential_id,
		...(env.trim() === "" ? {} : { env: env.trim() }),
	}))
	return chosen.length === 0 ? {} : { machine_credentials: chosen }
}

export const hasMachineProblem = (
	machine: MachineChoices,
	credentials: ReadonlyArray<JsonVaultCredential>,
): boolean => {
	const shown = shownMachine(machine, credentials)
	return (
		Object.keys(shown).length > MAX_MACHINE_CREDENTIALS ||
		Object.values(problemsOf(shown)).some((problem) => problem !== undefined)
	)
}

export function MachineCredentialFields({
	credentials,
	vaults,
	machine,
	onMachine,
	checking = false,
}: {
	readonly credentials: ReadonlyArray<JsonVaultCredential>
	readonly vaults: ReadonlyArray<JsonVault>
	readonly machine: MachineChoices
	readonly onMachine: (next: MachineChoices) => void
	readonly checking?: boolean
}): React.JSX.Element {
	const shown = shownMachine(machine, credentials)
	const full = Object.keys(shown).length >= MAX_MACHINE_CREDENTIALS
	const usable = forMachine(credentials)
	const problems = problemsOf(shown)
	const without = (id: string): MachineChoices =>
		Object.fromEntries(Object.entries(machine).filter(([chosen]) => chosen !== id))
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
					const problem = problems[credential.id]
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
			{checking
				? null
				: goneMachine(machine, credentials).map((id) => (
						<Callout key={id} tone="error">
							Credential {shortId(id)} is no longer in the chosen vaults, or was archived, and
							won&apos;t be sent.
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
