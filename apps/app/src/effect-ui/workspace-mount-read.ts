import { artifactsInspectSkill, artifactsVersionsRetrieve } from "@checkfu/sdk/fetch"
import { MAX_QUERY_INTEGER } from "@checkfu/sdk/Limits"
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
					: MountStatus.Gone({ name: store.name })
			}
			case "artifact": {
				const pinned = version === undefined ? undefined : Number(version)
				if (
					pinned !== undefined &&
					(!Number.isSafeInteger(pinned) || pinned < 1 || pinned > MAX_QUERY_INTEGER)
				) {
					return MountStatus.Invalid({
						message: "Enter a positive whole number for the Artifact version.",
					})
				}
				const artifact = await checkfu.artifacts.retrieve(id, signal)
				if (pinned !== undefined && pinned !== artifact.version) {
					const available = await apiRequest(artifactsVersionsRetrieve, {
						path: { artifact_id: id, version: pinned },
						signal,
					}).catch((error: unknown) => {
						if (error instanceof ApiError && error.status === 404) {
							return undefined
						}
						throw error
					})
					if (available === undefined) {
						return MountStatus.Invalid({
							message: `Artifact version ${pinned} is unavailable. Choose another version.`,
						})
					}
				}
				return MountStatus.Active({
					label: `${artifact.name} (v${pinned ?? artifact.version})`,
					name: artifact.name,
				})
			}
			case "skill": {
				const pinned = version === undefined ? undefined : Number(version)
				if (pinned !== undefined && (!Number.isSafeInteger(pinned) || pinned < 1)) {
					return MountStatus.Invalid({
						message: "Enter a positive whole number for the skill version.",
					})
				}
				const inspection = await apiRequest(artifactsInspectSkill, {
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
					? MountStatus.Active({
							label: `${inspection.name} (v${inspection.version})`,
							name: inspection.name,
						})
					: MountStatus.Invalid({
							message: `Version ${inspection.version} cannot be mounted. ${inspection.message.replace(/^./u, (first) => first.toUpperCase())}`,
						})
			}
			case "file": {
				const file = await checkfu.files.retrieve(id, signal)
				return file.id === id ? MountStatus.Active({ label: file.filename }) : MountStatus.Gone({})
			}
		}
	} catch (error) {
		return error instanceof ApiError && error.status === 404
			? MountStatus.Gone({})
			: MountStatus.Failed({ signedOut: isSignedOut(error) })
	}
}
