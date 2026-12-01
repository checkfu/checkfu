import {
	MACHINE_ENV_NAME,
	MAX_MACHINE_CREDENTIAL_ENV_LENGTH,
	isReservedMachineEnv,
} from "@checkfu/sdk/MachineCredentialEnv"

export type MachineChoices = Readonly<Record<string, string>>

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
