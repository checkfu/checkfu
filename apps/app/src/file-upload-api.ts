import { CheckfuFetchError } from "@checkfu/sdk/fetch"
import { MAX_FILE_BYTES } from "@checkfu/sdk/Limits"
import { OTHER_KEY, OTHER_KEY_STATUS } from "../session-scope.ts"
import { dashboardFetch } from "./dashboard-fetch.ts"

export interface UploadedFile {
	readonly id: string
	readonly filename: string
}

const isUploadedFile = (value: unknown): value is UploadedFile =>
	typeof value === "object" &&
	value !== null &&
	"id" in value &&
	typeof value.id === "string" &&
	"filename" in value &&
	typeof value.filename === "string"

export async function uploadFile(
	file: File,
	idempotencyKey: string,
	signal: AbortSignal,
	expiresInSeconds?: number,
): Promise<UploadedFile> {
	if (file.size > MAX_FILE_BYTES) {
		throw new Error(`A file may be at most ${MAX_FILE_BYTES / 1024 / 1024} MiB.`)
	}
	const query = new URLSearchParams({
		filename: file.name,
		content_type: file.type || "application/octet-stream",
	})
	if (expiresInSeconds !== undefined) {
		query.set("expires_in_seconds", String(expiresInSeconds))
	}
	const response = await dashboardFetch(`/v1/files?${query}`, {
		method: "POST",
		headers: { "content-type": "application/octet-stream", "idempotency-key": idempotencyKey },
		body: file,
		signal,
	})
	if (response.status === 401) {
		throw new CheckfuFetchError(401, null, "Sign in again to upload files.")
	}
	if (response.status === OTHER_KEY_STATUS) {
		throw new CheckfuFetchError(OTHER_KEY_STATUS, null, OTHER_KEY)
	}
	if (!response.ok) {
		throw new Error(`The file could not be uploaded (${response.status}). Retry the upload.`)
	}
	const saved: unknown = await response.json()
	if (!isUploadedFile(saved)) {
		throw new Error("The upload returned an unreadable file. Retry the upload.")
	}
	return saved
}
