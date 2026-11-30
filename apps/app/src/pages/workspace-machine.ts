import { MAX_MACHINE_CREDENTIALS } from "@checkfu/sdk/Limits"
import type { Credential } from "../effect-ui/WorkspaceCredentials.ts"
import type { Workspace } from "../effect-ui/WorkspaceData.ts"
import { problemsOf } from "./session-machine-choices.ts"

export const machineChoices = (workspace: Workspace, credentials: ReadonlyArray<Credential>) =>
	credentials.filter(
		(entry) => entry.scope.match === "prefix" && workspace.vaultIds.includes(entry.vault_id),
	)

export function workspaceMachine(workspace: Workspace, credentials: ReadonlyArray<Credential>) {
	const available = new Set(machineChoices(workspace, credentials).map(({ id }) => id))
	const shown = Object.fromEntries(
		Object.entries(workspace.machine).filter(([id]) => available.has(id)),
	)
	const problems = problemsOf(shown)
	return {
		problems,
		gone: Object.keys(workspace.machine).filter((id) => !available.has(id)),
		invalid:
			Object.keys(shown).length > MAX_MACHINE_CREDENTIALS ||
			Object.values(problems).some((value) => value !== undefined),
		bindings: Object.entries(shown).map(([credential_id, env]) => ({
			credential_id,
			...(env.trim() === "" ? {} : { env: env.trim() }),
		})),
	}
}
