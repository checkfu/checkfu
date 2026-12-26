import * as Schema from "effect/Schema"
import { ArtifactId } from "./Artifact.id.ts"

export interface MadeFrom {
	readonly artifact_id: ArtifactId
	readonly version: number
}

const SEPARATOR = "@"
const isArtifactId = Schema.is(ArtifactId)

export const encodeMadeFrom = (source: MadeFrom): string =>
	`${source.artifact_id}${SEPARATOR}${source.version}`

export const decodeMadeFrom = (text: string): MadeFrom | null => {
	const [artifactId = "", version = "", ...rest] = text.split(SEPARATOR)
	const number = Number(version)
	return rest.length === 0 &&
		isArtifactId(artifactId) &&
		String(number) === version &&
		Number.isSafeInteger(number) &&
		number >= 1
		? { artifact_id: artifactId, version: number }
		: null
}
