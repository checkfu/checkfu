import { byteSize } from "./artifact-view.ts"
import { RESOURCE_LABELS } from "./session-resources.ts"
import type { SessionResourceItem } from "./session-resource-input.ts"

export interface ResourceSummary {
	readonly label: string
	readonly name: string
	readonly detail: string
}

export const describeResource = (resource: SessionResourceItem): ResourceSummary => {
	switch (resource.type) {
		case "github_repository": {
			const checkout = resource.checkout
			const ref =
				checkout === null
					? "default branch"
					: checkout.type === "branch"
						? checkout.name
						: checkout.type === "commit"
							? checkout.sha.slice(0, 12)
							: `pull request #${checkout.number}`
			const access = resource.access === "read_only" ? "read-only" : "read-write"
			return {
				label: RESOURCE_LABELS.github_repository,
				name: resource.url,
				detail: `${ref} · ${access}`,
			}
		}
		case "memory_store":
			return {
				label: RESOURCE_LABELS.memory_store,
				name: resource.name,
				detail: resource.access === "read_only" ? "read-only" : "read-write",
			}
		case "artifact":
		case "skill":
			return {
				label: RESOURCE_LABELS[resource.type],
				name: resource.name,
				detail: `v${resource.version}${resource.type === "artifact" && resource.access === "read_write" ? " · writable" : ""}`,
			}
		case "file":
			return {
				label: "File",
				name: resource.mount_path,
				detail:
					resource.file_status === "deleted" ? "deleted" : `${byteSize(resource.size)} · read-only`,
			}
	}
}
