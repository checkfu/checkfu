import * as Cloudflare from "@alchemy.run/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { ArtifactBucket, ENVIRONMENT_LAYER_ROOT } from "../Artifacts/ArtifactBucket.ts"
import { deleteUntilEmpty } from "../Artifacts/ArtifactStore.ts"

const LIST_PAGE_SIZE = 1000

/** Removes the stored setup layers of an Environment. A failure is a defect; removing them again is safe. */
export class EnvironmentLayerObjects extends Context.Service<
	EnvironmentLayerObjects,
	{ readonly erase: (environmentId: string) => Effect.Effect<void> }
>()("@checkfu/api/EnvironmentLayerObjects") {}

/** Erases over a bucket's own list and delete. The prefix ends in a slash, so it names one Environment. */
export const environmentLayerObjectsOf = <E>(bucket: {
	readonly list: (prefix: string, limit: number) => Effect.Effect<Array<string>, E>
	readonly delete: (keys: Array<string>) => Effect.Effect<void, E>
}): EnvironmentLayerObjects["Service"] => ({
	erase: (environmentId) =>
		Effect.orDie(
			deleteUntilEmpty(
				bucket.list(`${ENVIRONMENT_LAYER_ROOT}${environmentId}/`, LIST_PAGE_SIZE),
				bucket.delete,
			),
		),
})

export const EnvironmentLayerObjectsR2 = Layer.effect(
	EnvironmentLayerObjects,
	Effect.gen(function* () {
		const bucket = yield* Cloudflare.R2.ReadWriteBucket(yield* Effect.orDie(ArtifactBucket))
		const runtime = yield* Cloudflare.Worker
		return environmentLayerObjectsOf({
			list: (prefix, limit) =>
				bucket.list({ prefix, limit }).pipe(
					Effect.map((page) => page.objects.map(({ key }) => key)),
					Effect.provideService(RuntimeContext, runtime),
				),
			delete: (keys) => bucket.delete(keys).pipe(Effect.provideService(RuntimeContext, runtime)),
		})
	}),
)
