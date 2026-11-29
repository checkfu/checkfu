import type { JsonVaultCredential } from "@checkfu/sdk/client"

export type MachineChoices = Readonly<Record<string, string>>

export const NO_MACHINE_CREDENTIALS: MachineChoices = {}

const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/u

export const envProblem = (name: string): string | undefined =>
	name === "" || ENV_NAME.test(name)
		? undefined
		: "Use capitals, digits and underscores, starting with a letter or underscore."

export const forMachine = (credentials: ReadonlyArray<JsonVaultCredential>) =>
	credentials.filter(
		(credential) =>
			credential.auth.scope.match === "prefix" &&
			credential.archived_at === null &&
			credential.custody === "held",
	)

export const missingMachineCredentials = (
	machine: MachineChoices,
	credentials: ReadonlyArray<JsonVaultCredential>,
): ReadonlyArray<string> => {
	const available = new Set(forMachine(credentials).map((credential) => credential.id))
	return Object.keys(machine).filter((id) => !available.has(id))
}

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
