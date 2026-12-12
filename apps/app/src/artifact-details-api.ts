import { apiRequest as request } from "./api.ts"

export const artifactDetails = {
	delete: (artifact_id: string) => request("artifacts.delete", { path: { artifact_id } }),
}
