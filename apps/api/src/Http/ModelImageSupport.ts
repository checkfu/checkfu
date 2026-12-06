import * as Context from "effect/Context"
import * as Effect from "effect/Effect"

export const ModelImageSupport = Context.Reference<
	(provider: string, model: string) => Effect.Effect<boolean | null>
>("@checkfu/api/ModelImageSupport", {
	defaultValue: () => () => Effect.succeed(null),
})
