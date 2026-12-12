import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type { ArtifactId } from "./Artifact.id.ts"

export interface ArtifactBytesService {
	readonly purge: (args: { readonly artifact_id: ArtifactId }) => Effect.Effect<void>
	readonly release: (args: {
		readonly artifact_id: ArtifactId
		readonly reservation: number
	}) => Effect.Effect<void>
}

export class ArtifactBytes extends Context.Service<ArtifactBytes, ArtifactBytesService>()(
	"@checkfu/domain/ArtifactBytes",
) {
	static readonly toLayer = <E, R>(impl: Effect.Effect<ArtifactBytesService, E, R>) =>
		Layer.effect(ArtifactBytes, impl)
}

export const ArtifactBytesKept = ArtifactBytes.toLayer(
	Effect.succeed({ purge: () => Effect.void, release: () => Effect.void }),
)
