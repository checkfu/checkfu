import * as Effect from "effect/Effect"
import { configuredCustomProviders } from "./PiCatalog.ts"

/** Builds a predicate checking whether a provider/model accepts image inputs. */
export const makePiModelImageSupport = Effect.gen(function* () {
	const customProviders = yield* configuredCustomProviders
	const getModels = yield* Effect.cached(
		Effect.promise(() => import("./PiModels.ts")).pipe(
			Effect.map(({ createPiModels }) =>
				createPiModels({ openai: null, anthropic: null }, undefined, { customProviders }),
			),
		),
	)
	return (provider: string, model: string) =>
		Effect.map(
			Effect.andThen(
				Effect.promise(async () =>
					(await import("@checkfu/pi/provider-runtime")).loadModelTables([provider]),
				),
				getModels,
			),
			(models) => models.getModel(provider, model)?.input.includes("image") === true,
		)
})
