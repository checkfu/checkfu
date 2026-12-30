import { agentProjectFiles } from "@checkfu/authoring/document"
import type { JsonAgent } from "@checkfu/sdk/client"
import { strToU8, zipSync } from "fflate"
import { agentsRetrieve } from "@checkfu/sdk/fetch"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import { projectTarget } from "./project-export.ts"

export const archiveProject = (project: {
	readonly stem: string
	readonly files: Readonly<Record<string, string>>
}) => {
	const files = Object.fromEntries(
		Object.entries(project.files).map(([path, text]) => [path, strToU8(text)]),
	)
	return { filename: `${project.stem}.zip`, contents: zipSync(files) }
}

export const agentProjectArchive = async (
	agent: JsonAgent,
	baseUrl: string,
	workspaceId?: WorkspaceId,
) => archiveProject(await agentProjectFiles(agent, baseUrl, workspaceId))

export const downloadProject = (archive: ReturnType<typeof archiveProject>): void => {
	const url = URL.createObjectURL(
		new Blob([new Uint8Array(archive.contents)], { type: "application/zip" }),
	)
	const link = document.createElement("a")
	link.href = url
	link.download = archive.filename
	try {
		link.click()
	} finally {
		URL.revokeObjectURL(url)
	}
}

export const downloadAgentProject = async (agent: JsonAgent): Promise<void> => {
	const { apiUrl, workspaceId, request } = await projectTarget()
	const saved = await request(agentsRetrieve, {
		path: { agent_id: agent.id },
		query: { version: agent.version },
	})
	if (saved.id !== agent.id || saved.version !== agent.version || saved.archived_at !== null) {
		throw new Error("Reload this tab to export an available Agent version.")
	}
	downloadProject(await agentProjectArchive(saved, apiUrl, workspaceId))
}
