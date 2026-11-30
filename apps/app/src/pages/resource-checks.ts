import { isRelativeFileMountPath } from "@checkfu/sdk/PathSegment"
import { useQueries } from "@tanstack/react-query"
import { isSignedOut } from "../api.ts"
import { artifactQuery, fileQuery, lookup, memoryStoreQuery } from "../queries.ts"
import type { Lookup } from "../queries.ts"
import { artifactMountError } from "../session-resources.ts"
import type { ResourceDraft } from "../session-resources.ts"

export type ResourceDraftRow = ResourceDraft & { readonly key: string }

export type MountCheck = Lookup<string> & {
	readonly retry: () => void
	readonly signedOut?: boolean
}

export const resourceMountErrors = (
	drafts: ReadonlyArray<ResourceDraftRow>,
	checks: ReadonlyMap<string, MountCheck>,
) => {
	const errors = new Map<string, string>()
	const owners = new Map<string, string>()
	const files = new Map<string, string>()
	for (const draft of drafts) {
		if (draft.type === "file") {
			const check = checks.get(draft.key)
			const path =
				draft.mountPath === "" && check?.state === "active" ? check.found : draft.mountPath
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
		if (draft.type !== "artifact" || draft.mountPath === "") {
			continue
		}
		const error = artifactMountError(draft.mountPath)
		if (error !== undefined) {
			errors.set(draft.key, error)
			continue
		}
		if (draft.artifactId === "") {
			continue
		}
		const owner = owners.get(draft.mountPath)
		if (owner === undefined) {
			owners.set(draft.mountPath, draft.key)
		} else {
			const duplicate = "Choose a different directory for each Artifact."
			errors.set(owner, duplicate)
			errors.set(draft.key, duplicate)
		}
	}
	return errors
}

const mountCheck = <T>(
	query: {
		readonly data: T | undefined
		readonly error: unknown
		readonly isFetching: boolean
		readonly refetch: () => void
	},
	describe: (item: T) => string,
	active?: (item: T) => boolean,
): MountCheck => {
	const retry = () => void query.refetch()
	const status = lookup(query, active)
	if (query.isFetching) {
		return { state: "pending", retry }
	}
	return status.state === "active"
		? { state: "active", found: describe(status.found), retry }
		: { ...status, retry, signedOut: isSignedOut(query.error) }
}

const useFileChecks = (drafts: ReadonlyArray<ResourceDraftRow>) => {
	const fileIds = [
		...new Set(drafts.flatMap((draft) => (draft.type === "file" ? [draft.fileId] : []))),
	]
	return useQueries({
		queries: fileIds.map((id) => ({ ...fileQuery(id), retry: false })),
		combine: (queries) =>
			new Map(
				queries.flatMap((query, index) => {
					const id = fileIds[index]
					return id === undefined
						? []
						: [
								[
									id,
									mountCheck(
										query,
										(value) => value.filename,
										(value) => value.id === id,
									),
								] as const,
							]
				}),
			),
	})
}

export const useMountChecks = (drafts: ReadonlyArray<ResourceDraftRow>) => {
	const storeIds = [
		...new Set(
			drafts.flatMap((draft) =>
				draft.type === "memory_store" && draft.memoryStoreId !== "" ? [draft.memoryStoreId] : [],
			),
		),
	]
	const artifactIds = [
		...new Set(
			drafts.flatMap((draft) =>
				(draft.type === "artifact" || draft.type === "skill") && draft.artifactId !== ""
					? [draft.artifactId]
					: [],
			),
		),
	]
	const stores = useQueries({
		queries: storeIds.map((id) => ({ ...memoryStoreQuery(id), retry: false })),
		combine: (results) =>
			results.map((query) =>
				mountCheck(
					query,
					(store) => store.name,
					(store) => store.archived_at === null,
				),
			),
	})
	const artifacts = useQueries({
		queries: artifactIds.map((id) => ({ ...artifactQuery(id), retry: false })),
		combine: (results) =>
			results.map((query) =>
				mountCheck(query, (artifact) => `${artifact.name} (v${artifact.version})`),
			),
	})
	const files = useFileChecks(drafts)
	const checks = new Map<string, MountCheck>()
	for (const draft of drafts) {
		const result =
			draft.type === "memory_store"
				? stores[storeIds.indexOf(draft.memoryStoreId)]
				: draft.type === "github_repository"
					? undefined
					: draft.type === "file"
						? files.get(draft.fileId)
						: artifacts[artifactIds.indexOf(draft.artifactId)]
		if (result !== undefined) {
			checks.set(draft.key, result)
		}
	}
	return checks
}
