import { mountSegment } from "@checkfu/sdk/PathSegment"
import { isRepositoryMountPath, isRepositoryUrl } from "@checkfu/sdk/Repository"
import { mountKey, mountReferenceKey } from "../effect-ui/WorkspaceData.ts"
import type { MountStatus, ResourceRow } from "../effect-ui/WorkspaceData.ts"
import { checkoutError, namesResource, repositoryUrlOf } from "../session-resources.ts"
import { resourceMountErrors } from "./resource-mount-errors.ts"

export const mountStatus = (
	resources: ReadonlyArray<ResourceRow>,
	lookups: ReadonlyArray<{
		readonly ref: NonNullable<ReturnType<typeof mountKey>>
		readonly result: MountStatus
	}>,
	waiting: boolean,
) => {
	const found = new Map(lookups.map(({ ref, result }) => [mountReferenceKey(ref), result] as const))
	const checks = new Map<string, MountStatus>()
	const defaultPaths = new Map<string, string>()
	for (const row of resources) {
		const ref = mountKey(row)
		const result = ref === undefined ? undefined : found.get(mountReferenceKey(ref))
		if (result !== undefined && !waiting) {
			checks.set(row.key, result)
		}
		if (result?._tag === "Active" && row.type === "file") {
			defaultPaths.set(row.key, result.label)
		}
		if (result?._tag === "Active" && row.type === "artifact" && result.name !== undefined) {
			defaultPaths.set(row.key, mountSegment(result.name, row.artifactId))
		}
	}
	const errors = resourceMountErrors(resources, defaultPaths)
	const valid =
		errors.size === 0 &&
		resources.every(
			(row) =>
				namesResource(row) &&
				checkoutError(row) === undefined &&
				(row.type === "github_repository"
					? isRepositoryUrl(repositoryUrlOf(row.url)) &&
						(row.mountPath.trim() === "" || isRepositoryMountPath(row.mountPath.trim()))
					: checks.get(row.key)?._tag === "Active"),
		)
	return { checks, errors, valid }
}
