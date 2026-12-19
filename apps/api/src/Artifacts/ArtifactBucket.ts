import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Config from "effect/Config"
import { SourceError } from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import { FILE_UPLOAD_WINDOW_SECONDS } from "@checkfu/sdk/Limits"
import { JURISDICTION_ENV, placement } from "../Placement.ts"

/** Key prefix of environment layers, which expire and are built again from their setup. */
export const ENVIRONMENT_LAYER_ROOT = "env-layers/"

const ENVIRONMENT_LAYER_DAYS = 30

/** Base R2 bucket deployment properties for the shared artifact bucket. */
export const ARTIFACT_BUCKET_PROPS = {
	forceDestroy: true,
	lifecycleRules: [
		{
			id: "abort-unfinished-file-uploads",
			prefix: "files/",
			abortMultipartUploadsTransition: {
				condition: { type: "Age", maxAge: FILE_UPLOAD_WINDOW_SECONDS },
			},
		},
		{
			id: "expire-environment-layers",
			prefix: ENVIRONMENT_LAYER_ROOT,
			deleteObjectsTransition: {
				condition: { type: "Age", maxAge: 60 * 60 * 24 * ENVIRONMENT_LAYER_DAYS },
			},
		},
	],
} satisfies Cloudflare.R2.BucketProps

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
