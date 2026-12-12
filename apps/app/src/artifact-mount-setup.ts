import { MAX_QUERY_INTEGER } from "@checkfu/sdk/Limits"
import { hrefWith } from "./effect-ui/Navigation.ts"
import type { ArtifactSetupSearch } from "./effect-ui/routes.ts"

export interface ArtifactMountPin {
	readonly id: string
	readonly version: number
	readonly kind: "artifact" | "skill"
}

export const artifactMountRow = ({ id, version, kind }: ArtifactMountPin) => {
	const reference = { key: `artifact-${id}`, artifactId: id, version: String(version) }
	return kind === "skill"
		? { ...reference, type: "skill" as const }
		: { ...reference, type: "artifact" as const, mountPath: "" }
}

export const readArtifactMount = ({
	artifact,
	artifact_version,
	artifact_use,
}: ArtifactSetupSearch): ArtifactMountPin | undefined => {
	const version = Number(artifact_version)
	if (
		artifact === undefined ||
		artifact.trim() === "" ||
		!Number.isSafeInteger(version) ||
		version < 1 ||
		version > MAX_QUERY_INTEGER ||
		(artifact_use !== undefined && artifact_use !== "skill")
	) {
		return undefined
	}
	return { id: artifact, version, kind: artifact_use === "skill" ? "skill" : "artifact" }
}

export const artifactMountPath = (
	path: "/sessions/new" | "/automations/new",
	{ id, version, kind }: ArtifactMountPin,
) =>
	hrefWith(path, {
		artifact: id,
		artifact_version: version,
		artifact_use: kind === "skill" ? "skill" : undefined,
	})
