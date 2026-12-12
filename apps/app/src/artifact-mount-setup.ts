import { hrefWith } from "./effect-ui/Navigation.ts"

export interface ArtifactMountPin {
	readonly id: string
	readonly version: number
	readonly kind: "artifact" | "skill"
}

export const artifactMountPath = (path: "/sessions/new", { id, version, kind }: ArtifactMountPin) =>
	hrefWith(path, {
		artifact: id,
		artifact_version: version,
		artifact_use: kind === "skill" ? "skill" : undefined,
	})
