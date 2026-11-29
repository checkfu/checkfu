import type { JsonVaultCredential } from "@checkfu/sdk/client"
import { MAX_MACHINE_CREDENTIALS } from "@checkfu/sdk/Limits"
import {
	MACHINE_ENV_NAME,
	MAX_MACHINE_CREDENTIAL_ENV_LENGTH,
	isReservedMachineEnv,
} from "@checkfu/sdk/MachineCredentialEnv"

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

export const forMachine = (credentials: ReadonlyArray<JsonVaultCredential>) =>
	credentials.filter(
		(credential) =>
			credential.auth.scope.match === "prefix" &&
			credential.archived_at === null &&
			credential.custody === "held",
	)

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

export const problemsOf = (
	machine: MachineChoices,
): Readonly<Record<string, string | undefined>> => {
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
