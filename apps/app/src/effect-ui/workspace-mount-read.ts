import { ApiError, apiRequest, checkfu, isSignedOut } from "../api.ts"
import { MountStatus } from "./WorkspaceData.ts"
import type { MountKey } from "./WorkspaceData.ts"

export const checkMount = async (
	{ kind, id, version }: MountKey,
	signal: AbortSignal,
): Promise<MountStatus> => {
	try {
		switch (kind) {
			case "memory": {
				const store = await checkfu.memoryStores.retrieve(id, signal)
				return store.archived_at === null
					? MountStatus.Active({ label: store.name })
					: MountStatus.Gone()
			}
			case "artifact": {
				const artifact = await checkfu.artifacts.retrieve(id, signal)
				return MountStatus.Active({ label: `${artifact.name} (v${artifact.version})` })
			}
			case "skill": {
				const pinned = version === undefined ? undefined : Number(version)
				if (pinned !== undefined && (!Number.isSafeInteger(pinned) || pinned < 1)) {
					return MountStatus.Invalid({
						message: "Enter a positive whole number for the skill version.",
					})
				}
				const inspection = await apiRequest("artifacts.inspectSkill", {
					path: { artifact_id: id },
					...(pinned === undefined ? {} : { query: { version: pinned } }),
					signal,
				}).catch((error: unknown) => {
					if (
						pinned !== undefined &&
						error instanceof ApiError &&
						(error.status === 400 || error.status === 404)
					) {
						return undefined
					}
					throw error
				})
				if (inspection === undefined) {
					return MountStatus.Invalid({ message: `Skill version ${pinned} is unavailable.` })
				}
				return inspection.ok
					? MountStatus.Active({ label: `${inspection.name} (v${inspection.version})` })
					: MountStatus.Invalid({
							message: `Version ${inspection.version} cannot be mounted. ${inspection.message.replace(/^./u, (first) => first.toUpperCase())}`,
						})
			}
			case "file": {
				const file = await checkfu.files.retrieve(id, signal)
				return file.id === id ? MountStatus.Active({ label: file.filename }) : MountStatus.Gone()
			}
		}
	} catch (error) {
		return error instanceof ApiError && error.status === 404
			? MountStatus.Gone()
			: MountStatus.Failed({ signedOut: isSignedOut(error) })
	}
}
