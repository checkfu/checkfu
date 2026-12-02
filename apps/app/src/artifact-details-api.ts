import type { CreateArtifactLinkBody } from "@checkfu/sdk/Api"
import type { FetchInput } from "@checkfu/sdk/fetch"
import { apiRequest as request, withSignal } from "./api.ts"

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null

const isNonNegativeInteger = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0

const artifactDatabaseSummary = (data: unknown, id: string) => {
	if (
		!isObject(data) ||
		!("type" in data) ||
		data.type !== "artifact_database" ||
		!("artifact_id" in data) ||
		data.artifact_id !== id ||
		!("bytes" in data) ||
		!isNonNegativeInteger(data.bytes) ||
		!("collections" in data) ||
		!Array.isArray(data.collections)
	) {
		throw new Error("The Artifact database summary is unavailable.")
	}
	let documents = 0
	for (const item of data.collections as ReadonlyArray<unknown>) {
		if (!isObject(item) || !("documents" in item) || !isNonNegativeInteger(item.documents)) {
			throw new Error("The Artifact database summary is unavailable.")
		}
		documents += item.documents
	}
	if (!Number.isSafeInteger(documents)) {
		throw new Error("The Artifact database summary is unavailable.")
	}
	return { bytes: data.bytes, documents }
}

export const describeArtifactDatabase = async (artifact_id: string, signal?: AbortSignal) =>
	artifactDatabaseSummary(
		await request("artifacts.data.describe", { path: { artifact_id }, ...withSignal(signal) }),
		artifact_id,
	)

export const artifactDetails = {
	link: (artifact_id: string, version: number, body: CreateArtifactLinkBody) =>
		request("artifacts.versions.link", { path: { artifact_id, version }, body }),
	publish: (
		artifact_id: string,
		body: NonNullable<FetchInput<"artifacts.publish">["body"]>,
		idempotencyKey: string,
	) => request("artifacts.publish", { path: { artifact_id }, body, idempotencyKey }),
	unpublish: (artifact_id: string, address: string, idempotencyKey: string) =>
		request("artifacts.unpublish", {
			path: { artifact_id },
			query: { if_current: address },
			idempotencyKey,
		}),
	delete: (artifact_id: string) => request("artifacts.delete", { path: { artifact_id } }),
}
