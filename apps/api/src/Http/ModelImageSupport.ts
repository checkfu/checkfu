import type { StoredProviderAddress } from "@checkfu/pi/provider-runtime"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"

/** Whether a model reads images. `stored` is the address a workspace saved for its provider. */
export const ModelImageSupport = Context.Reference<
	(provider: string, model: string, stored?: StoredProviderAddress) => Effect.Effect<boolean | null>
>("@checkfu/api/ModelImageSupport", {
	defaultValue: () => () => Effect.succeed(null),
})
