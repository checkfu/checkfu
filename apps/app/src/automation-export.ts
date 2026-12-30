import { automationProjectFiles } from "@checkfu/authoring/document"
import { archiveProject, downloadProject } from "./agent-export.ts"
import { agentsRetrieve, automationsRetrieve, environmentsRetrieve } from "@checkfu/sdk/fetch"
import { ApiError } from "./api.ts"
import { projectTarget } from "./project-export.ts"

const requireExportDependency = <T>(read: Promise<T>, unavailable: string) =>
	read.catch((error: unknown) => {
		if (error instanceof ApiError && error.status === 404) {
			throw new Error(unavailable)
		}
		throw error
	})

export const exportSavedAutomation = async (id: string): Promise<void> => {
	const { request, apiUrl, workspaceId } = await projectTarget()
	const automation = await request(automationsRetrieve, { path: { automation_id: id } })
	if (automation.archived_at !== null) {
		throw new Error("Archived automations cannot be exported.")
	}
	const pin = automation.agent
	const environmentId = automation.environment_id
	await Promise.all([
		pin === null
			? undefined
			: (async () => {
					const message = `Agent ${pin.id} version ${pin.version} is unavailable.`
					const agent = await requireExportDependency(
						request(agentsRetrieve, {
							path: { agent_id: pin.id },
							query: { version: pin.version },
						}),
						message,
					)
					if (agent.id !== pin.id || agent.version !== pin.version || agent.archived_at !== null) {
						throw new Error(message)
					}
				})(),
		environmentId === null
			? undefined
			: (async () => {
					const message = `Environment ${environmentId} is unavailable.`
					const environment = await requireExportDependency(
						request(environmentsRetrieve, { path: { environment_id: environmentId } }),
						message,
					)
					if (environment.id !== environmentId || environment.archived_at !== null) {
						throw new Error(message)
					}
				})(),
	])
	downloadProject(archiveProject(await automationProjectFiles(automation, apiUrl, workspaceId)))
}
