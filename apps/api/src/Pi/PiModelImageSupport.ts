import { storedProviderSpec } from "@checkfu/pi/catalog-providers"
import type { StoredProviderAddress } from "@checkfu/pi/provider-runtime"
import * as Effect from "effect/Effect"
import { configuredCustomProviders } from "./PiCatalog.ts"

/** Builds a predicate checking whether a provider/model accepts image inputs. */
export const makePiModelImageSupport = Effect.gen(function* () {
	const customProviders = yield* configuredCustomProviders
	const piModels = Effect.promise(() => import("./PiModels.ts"))
	const getModels = yield* Effect.cached(
		Effect.map(piModels, ({ createPiModels }) =>
			createPiModels({ openai: null, anthropic: null }, undefined, { customProviders }),
		),
	)
	// A provider the deployment does not define is built from the address its workspace saved.
	const modelsFor = (provider: string, stored: StoredProviderAddress | undefined) => {
		const spec = stored === undefined ? undefined : storedProviderSpec(provider, stored)
		return spec === undefined
			? getModels
			: Effect.map(piModels, ({ createPiModels }) =>
					createPiModels({ openai: null, anthropic: null }, undefined, {
						customProviders: [...customProviders, spec],
					}),
				)
	}
	return (provider: string, model: string, stored?: StoredProviderAddress) =>
		Effect.map(
			Effect.andThen(
				Effect.promise(async () =>
					(await import("@checkfu/pi/provider-runtime")).loadModelTables([provider]),
				),
				modelsFor(provider, stored),
			),
			(models) => models.getModel(provider, model)?.input.includes("image") === true,
		)
})
