import { ARTIFACT_MOUNT_ROOT, FILE_MOUNT_ROOT, isArtifactMountName } from "@checkfu/sdk/PathSegment"
import { REPOSITORY_COMMIT, isRepositoryBranch } from "@checkfu/sdk/Repository"
import type { CreateSessionBody } from "@checkfu/sdk/Api"
import type { JsonSession } from "@checkfu/sdk/client"

type CheckoutKind = "default" | "branch" | "commit"

export type ResourceDraft =
	| {
			readonly type: "github_repository"
			readonly url: string
			readonly token: string
			readonly checkout: string
			readonly checkoutKind: CheckoutKind
			readonly access: "read_write" | "read_only"
			readonly mountPath: string
	  }
	| {
			readonly type: "memory_store"
			readonly memoryStoreId: string
			readonly access: "read_write" | "read_only"
			readonly instructions: string
	  }
	| {
			readonly type: "artifact"
			readonly artifactId: string
			readonly version: string
			readonly mountPath: string
	  }
	| { readonly type: "skill"; readonly artifactId: string; readonly version: string }
	| { readonly type: "file"; readonly fileId: string; readonly mountPath: string }

export type ResourceType = ResourceDraft["type"]

type CreateSessionRequest = typeof CreateSessionBody.Encoded

export type ResourceBody = NonNullable<CreateSessionRequest["resources"]>[number]

type CheckoutDraft =
	| Pick<Extract<ResourceBody, { type: "github_repository" }>, "checkout">
	| { readonly error: string }

export const checkoutOf = (kind: CheckoutKind, text: string): CheckoutDraft => {
	const trimmed = text.trim()
	switch (kind) {
		case "default":
			return {}
		case "branch": {
			const checkout = { type: "branch", name: trimmed } as const
			return isRepositoryBranch(checkout.name)
				? { checkout }
				: { error: trimmed === "" ? "Enter a branch name." : "Enter a valid Git branch name." }
		}
		case "commit": {
			const checkout = { type: "commit", sha: trimmed.toLowerCase() } as const
			return REPOSITORY_COMMIT.test(checkout.sha)
				? { checkout }
				: { error: "Enter the full 40-character commit ID." }
		}
	}
}

export const checkoutError = (draft: ResourceDraft): string | undefined => {
	if (draft.type !== "github_repository") {
		return undefined
	}
	const parsed = checkoutOf(draft.checkoutKind, draft.checkout)
	return "error" in parsed ? parsed.error : undefined
}

export const repositoryUrlOf = (text: string): string =>
	text
		.trim()
		.replace(/\/$/u, "")
		.replace(/\.git$/u, "")

export const RESOURCE_LABELS: Readonly<Record<ResourceType, string>> = {
	github_repository: "Repository",
	memory_store: "Memory store",
	artifact: "Artifact files",
	skill: "Skill",
	file: "File",
}

export const emptyDraft = (type: Exclude<ResourceType, "file">): ResourceDraft =>
	type === "github_repository"
		? {
				type,
				url: "",
				token: "",
				checkout: "",
				checkoutKind: "default",
				mountPath: "",
				access: "read_write",
			}
		: type === "memory_store"
			? { type, memoryStoreId: "", access: "read_write", instructions: "" }
			: type === "artifact"
				? { type, artifactId: "", version: "", mountPath: "" }
				: { type, artifactId: "", version: "" }

export const namesResource = (draft: ResourceDraft): boolean =>
	(draft.type === "github_repository"
		? draft.url
		: draft.type === "memory_store"
			? draft.memoryStoreId
			: draft.type === "file"
				? draft.fileId
				: draft.artifactId
	).trim() !== ""

const filled = (value: string): string | undefined => {
	const trimmed = value.trim()
	return trimmed === "" ? undefined : trimmed
}

export const artifactMountError = (name: string): string | undefined =>
	name !== "" && !isArtifactMountName(name)
		? `Enter a single directory name under ${ARTIFACT_MOUNT_ROOT}.`
		: undefined

const versionOf = (version: string): { readonly version?: number } => {
	const trimmed = version.trim()
	return trimmed === "" ? {} : { version: Number(trimmed) }
}

export const resourceBody = (
	draft: ResourceDraft & {
		readonly original?: { readonly draft: ResourceDraft; readonly body: ResourceBody }
	},
): ResourceBody => {
	switch (draft.type) {
		case "github_repository": {
			const checkout = checkoutOf(draft.checkoutKind, draft.checkout)
			if ("error" in checkout) {
				throw new Error(checkout.error)
			}
			return {
				type: draft.type,
				url: repositoryUrlOf(draft.url),
				...(draft.token === "" ? {} : { authorization_token: draft.token }),
				...checkout,
				...(draft.access === "read_only" ? { access: draft.access } : {}),
				...(filled(draft.mountPath) === undefined ? {} : { mount_path: draft.mountPath.trim() }),
			}
		}
		case "memory_store": {
			const original = draft.original
			const instructions =
				original?.draft.type === "memory_store" &&
				original.body.type === "memory_store" &&
				original.draft.instructions === draft.instructions
					? original.body.instructions
					: filled(draft.instructions)
			return {
				type: draft.type,
				memory_store_id: draft.memoryStoreId,
				access: draft.access,
				...(instructions === undefined ? {} : { instructions }),
			}
		}
		case "artifact":
			return {
				type: draft.type,
				artifact_id: draft.artifactId.trim(),
				...versionOf(draft.version),
				...(draft.mountPath === "" ? {} : { mount_path: draft.mountPath }),
			}
		case "skill":
			return { type: draft.type, artifact_id: draft.artifactId.trim(), ...versionOf(draft.version) }
		case "file":
			return {
				type: "file",
				file_id: draft.fileId,
				...(draft.mountPath === "" ? {} : { mount_path: draft.mountPath }),
			}
	}
}

export const resourceIdentity = (draft: ResourceDraft) => {
	if (draft.type === "github_repository" && checkoutError(draft) !== undefined) {
		const { token, ...identity } = draft
		return { ...identity, ...(token === "" ? {} : { requires_token: true as const }) }
	}
	const body = resourceBody(draft)
	if (body.type !== "github_repository") {
		return body
	}
	const { authorization_token, ...identity } = body
	return {
		...identity,
		...(authorization_token === undefined ? {} : { requires_token: true as const }),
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

export const sessionResourceInput = (resource: SessionResourceItem): ResourceBody => {
	switch (resource.type) {
		case "github_repository":
			return {
				type: resource.type,
				url: resource.url,
				checkout: resource.checkout,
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
				version: resource.version,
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

const draftFor = (resource: ResourceBody): ResourceDraft => {
	switch (resource.type) {
		case "github_repository":
			return {
				type: resource.type,
				url: resource.url,
				token: "",
				access: resource.access ?? "read_write",
				mountPath: resource.mount_path ?? "",
				checkoutKind: resource.checkout?.type ?? "default",
				checkout:
					resource.checkout === undefined || resource.checkout === null
						? ""
						: resource.checkout.type === "branch"
							? resource.checkout.name
							: resource.checkout.sha,
			}
		case "memory_store":
			return {
				type: resource.type,
				memoryStoreId: resource.memory_store_id,
				access: resource.access ?? "read_write",
				instructions: resource.instructions ?? "",
			}
		case "artifact":
			return {
				type: resource.type,
				artifactId: resource.artifact_id,
				version: resource.version === undefined ? "" : String(resource.version),
				mountPath: resource.mount_path ?? "",
			}
		case "skill":
			return {
				type: resource.type,
				artifactId: resource.artifact_id,
				version: resource.version === undefined ? "" : String(resource.version),
			}
		case "file":
			return { type: resource.type, fileId: resource.file_id, mountPath: resource.mount_path ?? "" }
	}
}

export const resourceDraftsOf = (resources: ReadonlyArray<ResourceBody>) =>
	resources.map((body, index) => {
		const draft = draftFor(body)
		return { ...draft, key: `saved-resource-${index}`, original: { draft, body } }
	})
