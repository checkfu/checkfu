import { ArtifactId, ArtifactBytes } from "@checkfu/domain/Artifact"
import { describe, expect, it } from "@effect/vitest"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import { ArtifactBytesLive } from "../src/Artifacts/ArtifactBytesLive.ts"
import { ArtifactStore, ArtifactStoreError } from "../src/Artifacts/ArtifactStore.ts"
import { makeArtifactStoreMemory } from "../src/Artifacts/ArtifactStoreMemory.ts"
import { TEST_RUNTIME } from "./helpers/ApiHarness.ts"

const ID = ArtifactId.make("art_000000000000000000000001")

describe("Purging a deleted artifact", () => {
	it.effect("removes its files from the artifact store", () => {
		const purged: Array<string> = []
		return Effect.gen(function* () {
			yield* (yield* ArtifactBytes).purge({ artifact_id: ID })
			expect(purged).toEqual([ID])
		}).pipe(
			Effect.provideService(RuntimeContext, TEST_RUNTIME),
			Effect.provide(
				ArtifactBytesLive.pipe(
					Layer.provide(
						Layer.effect(
							ArtifactStore,
							Effect.map(ArtifactStore, (real) => ({
								...real,
								purge: (artifactId: string) =>
									Effect.sync(() => {
										purged.push(artifactId)
									}),
							})).pipe(Effect.provide(makeArtifactStoreMemory().layer)),
						),
					),
				),
			),
		)
	})

	it.effect("reports failure when the artifact store cannot be reached", () =>
		Effect.gen(function* () {
			const outcome = yield* Effect.exit((yield* ArtifactBytes).purge({ artifact_id: ID }))
			expect(Exit.isFailure(outcome)).toBe(true)
		}).pipe(
			Effect.provideService(RuntimeContext, TEST_RUNTIME),
			Effect.provide(
				ArtifactBytesLive.pipe(
					Layer.provide(
						Layer.effect(
							ArtifactStore,
							Effect.map(ArtifactStore, (real) => ({
								...real,
								purge: () => Effect.fail(new ArtifactStoreError({ cause: "unreachable" })),
							})).pipe(Effect.provide(makeArtifactStoreMemory().layer)),
						),
					),
				),
			),
		),
	)
})
