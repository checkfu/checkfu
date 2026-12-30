import { artifactsDeleteIfVersion } from "@checkfu/sdk/fetch"
import { apiRequest as request } from "./api.ts"

export const artifactDetails = {
	deleteIfVersion: (artifact_id: string, expected_version: number) =>
		request(artifactsDeleteIfVersion, { path: { artifact_id }, query: { expected_version } }),
}
