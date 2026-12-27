import { ARTIFACT_MOUNT_ROOT, FILE_MOUNT_ROOT } from "@checkfu/sdk/PathSegment"
import type { JsonSession } from "@checkfu/sdk/client"
import type { RepositoryCheckout } from "@checkfu/sdk/Schemas"
import type { ResourceBody } from "./session-resources.ts"

/** The branch, commit or pull request number a checkout names, as its form field holds it. */
export const checkoutText = (checkout: RepositoryCheckout): string => {
	switch (checkout.type) {
		case "branch":
			return checkout.name
		case "commit":
			return checkout.sha
		case "pull_request":
			return String(checkout.number)
	}
}

export type SessionResourceItem = JsonSession["resources"][number]

const relativeMount = (path: string, root: string) => {
	const prefix = root + "/"
	if (!path.startsWith(prefix)) {
		throw new Error("Invalid Session resource mount path.")
	}
	return path.slice(prefix.length)
}

export const reusableResources = (resources: ReadonlyArray<SessionResourceItem>) =>
	resources.filter((resource) => resource.type !== "file" || resource.file_status !== "deleted")

export const repositoryCloneOptions = ({
	depth,
	sparse_paths,
}: Pick<Extract<ResourceBody, { type: "github_repository" }>, "depth" | "sparse_paths">) => ({
	...(depth === undefined ? {} : { depth }),
	...(sparse_paths === undefined ? {} : { sparse_paths }),
})

export const sessionResourceInput = (resource: SessionResourceItem): ResourceBody => {
	switch (resource.type) {
		case "github_repository":
			return {
				type: resource.type,
				url: resource.url,
				checkout: resource.checkout,
				...repositoryCloneOptions(resource),
				access: resource.access,
				mount_path: resource.mount_path,
			}
		case "memory_store":
			return {
				type: resource.type,
				memory_store_id: resource.memory_store_id,
				access: resource.access,
				instructions: resource.instructions,
			}
		case "artifact":
			return {
				type: resource.type,
				artifact_id: resource.artifact_id,
				...(resource.access === undefined
					? { version: resource.version }
					: { access: resource.access }),
				mount_path: relativeMount(resource.mount_path, ARTIFACT_MOUNT_ROOT),
			}
		case "skill":
			return { type: resource.type, artifact_id: resource.artifact_id, version: resource.version }
		case "file":
			return {
				type: resource.type,
				file_id: resource.file_id,
				mount_path: relativeMount(resource.mount_path, FILE_MOUNT_ROOT),
			}
	}
}
