import { refuseInput } from "../ResourceInputError.ts"
import * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type { ArtifactStoreError } from "./ArtifactStore.ts"

export const ArtifactReadWaitTimeout = Context.Reference<Duration.Input>(
	"@checkfu/api/ArtifactReadWaitTimeout",
	{ defaultValue: () => "5 seconds" },
)

export const stored = <A, E extends { readonly _tag: string }, R>(
	effect: Effect.Effect<A, E | ArtifactStoreError, R>,
) =>
	effect.pipe(
		Effect.catchTag("ArtifactStoreError", (error) =>
			Effect.andThen(
				Effect.logError("Artifact storage failed", error),
				refuseInput("unavailable", "Artifact storage is unavailable. Retry the request."),
			),
		),
	)
