import type { ResourceDraft, ResourceType } from "./session-resources.ts"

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
