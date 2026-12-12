import * as Effect from "effect/Effect"
import { configuredCustomProviders } from "./PiCatalog.ts"
import { createPiModels } from "./PiModels.ts"

/** Builds a predicate checking whether a provider/model accepts image inputs. */
export const makePiModelImageSupport = Effect.gen(function* () {
	const customProviders = yield* configuredCustomProviders
	const models = createPiModels({ openai: null, anthropic: null }, undefined, { customProviders })
	return (provider: string, model: string) =>
		Effect.sync(() => models.getModel(provider, model)?.input.includes("image") === true)
})
