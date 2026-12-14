import { artifactsDelete } from "@checkfu/sdk/fetch"
import { apiRequest as request } from "./api.ts"

export const artifactDetails = {
	delete: (artifact_id: string) => request(artifactsDelete, { path: { artifact_id } }),
}
