import { storeInParts } from "../../src/Workspace/PartUpload.ts"
import type { WorkspaceStorageDepCachePort } from "../../src/Workspace/WorkspaceStorageProxy.ts"

/** Stores session archives in a map, in parts as the session's workspace stores them in R2. */
export const memoryArchives =
	(
		objects: Map<string, Uint8Array>,
		partBytes = 8 * 1024 * 1024,
	): WorkspaceStorageDepCachePort["putSession"] =>
	(key, body, maxBytes) =>
		storeInParts<Uint8Array>({
			body,
			partBytes,
			maxBytes,
			put: async (bytes) => {
				objects.set(key, Uint8Array.from(bytes))
			},
			begin: async () => ({
				uploadPart: async (_partNumber, bytes) => Uint8Array.from(bytes),
				complete: async (parts) => {
					objects.set(key, Buffer.concat(parts))
				},
				abort: async () => undefined,
			}),
		})
