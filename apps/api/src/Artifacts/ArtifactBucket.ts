import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Config from "effect/Config"
import { SourceError } from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import { JURISDICTION_ENV, placement } from "../Placement.ts"

/** Base R2 bucket deployment properties for the shared artifact bucket. */
export const ARTIFACT_BUCKET_PROPS = { forceDestroy: true } as const

/** Resolves R2 bucket properties for `ArtifactBucket` from the configured placement jurisdiction. */
export const artifactBucketProps: Config.Config<Cloudflare.R2.BucketProps> = Config.flatMap(
	placement,
	({ jurisdiction }): Config.Config<Cloudflare.R2.BucketProps> =>
		jurisdiction === undefined
			? Config.succeed(ARTIFACT_BUCKET_PROPS)
			: jurisdiction === "fedramp-high"
				? Config.fail(
						new SourceError({
							message: `${JURISDICTION_ENV}=${jurisdiction} places Durable Objects there, but R2 cannot keep artifact files in that jurisdiction. Use eu, fedramp or us, or leave it empty.`,
						}),
					)
				: Config.succeed({ ...ARTIFACT_BUCKET_PROPS, jurisdiction }),
)

/** Shared Alchemy R2 bucket storing content-addressed artifact, file, and repository blobs. */
export const ArtifactBucket = Effect.gen(function* () {
	return yield* Cloudflare.R2.Bucket("ArtifactBucket", yield* artifactBucketProps)
})
