import { isRelativeFileMountPath } from "@checkfu/sdk/PathSegment"
import { artifactMountError } from "../session-resources.ts"
import type { ResourceDraft } from "../session-resources.ts"

export type ResourceDraftRow = ResourceDraft & { readonly key: string }

export const resourceMountErrors = (
	drafts: ReadonlyArray<ResourceDraftRow>,
	/** The directory a File or Artifact mounts at when its own is left empty, by row key. */
	defaultPaths: ReadonlyMap<string, string>,
) => {
	const errors = new Map<string, string>()
	const owners = new Map<string, string>()
	const files = new Map<string, string>()
	for (const draft of drafts) {
		if (draft.type === "file") {
			const path = draft.mountPath || (defaultPaths.get(draft.key) ?? "")
			if (path === "") {
				continue
			}
			if (!isRelativeFileMountPath(path)) {
				errors.set(draft.key, "Enter a relative path inside the session's uploads directory.")
				continue
			}
			for (const [key, other] of files) {
				if (path === other || path.startsWith(`${other}/`) || other.startsWith(`${path}/`)) {
					const message = "Choose File paths that are neither equal nor inside one another."
					errors.set(key, message)
					errors.set(draft.key, message)
				}
			}
			files.set(draft.key, path)
			continue
		}
		if (draft.type !== "artifact") {
			continue
		}
		const error = draft.mountPath === "" ? undefined : artifactMountError(draft.mountPath)
		if (error !== undefined) {
			errors.set(draft.key, error)
			continue
		}
		const path = draft.mountPath || (defaultPaths.get(draft.key) ?? "")
		if (draft.artifactId === "" || path === "") {
			continue
		}
		const owner = owners.get(path)
		if (owner === undefined) {
			owners.set(path, draft.key)
		} else {
			const duplicate = "Choose a different directory for each Artifact."
			errors.set(owner, duplicate)
			errors.set(draft.key, duplicate)
		}
	}
	return errors
}
