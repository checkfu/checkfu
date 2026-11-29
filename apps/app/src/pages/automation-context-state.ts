import type { JsonAgent } from "@checkfu/sdk/client"
import type { AutomationContext } from "../automation-context.ts"
import { useVaultList } from "../vault-list.ts"
import {
	goneMachine,
	hasMachineProblem,
	machineCredentialsInVaults,
} from "./session-machine-choices.ts"
import { checkoutError, fileMountError, namesResource } from "../session-resources.ts"
import { artifactMountErrors, useMountChecks } from "./resource-checks.ts"
import {
	credentialServers,
	hasFailedLookup,
	hasGoneSelection,
	useSessionChoices,
} from "./session-credential-choices.ts"
import type { ExplicitCredentials } from "./session-credential-choices.ts"

export function useAutomationContext(
	context: AutomationContext,
	agent: JsonAgent | undefined,
	requiresMachineReview: boolean,
) {
	const checks = useMountChecks(context.resources)
	const errors = artifactMountErrors(context.resources)
	const servers = credentialServers(agent)
	const explicit: ExplicitCredentials = Object.fromEntries(
		context.bindings.map((binding) => [
			binding.mcp_server_name,
			{
				credential_id: binding.credential_id,
				...(binding.vault_id === undefined ? {} : { vault_id: binding.vault_id }),
			},
		]),
	)
	const usesVaults = servers.length > 0 || context.vaultIds.length > 0 || context.forMachine
	const vaultList = useVaultList(usesVaults)
	const choices = useSessionChoices(servers, vaultList.items, context.vaultIds, explicit)
	const unused =
		agent === undefined
			? []
			: context.bindings.filter(
					(binding) => !servers.some((server) => server.name === binding.mcp_server_name),
				)
	const machineCredentials = machineCredentialsInVaults(choices.credentials, context.vaultIds)
	const ready =
		(!requiresMachineReview ||
			!context.forMachine ||
			goneMachine(context.machine, machineCredentials).length === 0) &&
		errors.size === 0 &&
		unused.length === 0 &&
		context.resources.every(
			(resource) =>
				namesResource(resource) &&
				checkoutError(resource) === undefined &&
				fileMountError(resource) === undefined &&
				(resource.type === "github_repository"
					? resource.token === ""
					: checks.get(resource.key)?.state === "active"),
		) &&
		!(context.forMachine && hasMachineProblem(context.machine, machineCredentials)) &&
		!hasGoneSelection(choices.gone) &&
		!hasFailedLookup(choices.failed) &&
		!choices.checking
	return {
		checks,
		errors,
		explicit,
		vaultList,
		choices,
		machineCredentials,
		requiresMachineReview,
		unused,
		ready,
	}
}
