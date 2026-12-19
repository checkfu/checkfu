import type * as Cloudflare from "@alchemy.run/cloudflare"
import { RefreshedPriceTable } from "@checkfu/pi/usage"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

/** Key of the refreshed price table in the artifact bucket. */
export const REFRESHED_PRICES_KEY = "prices/refreshed.json"

const decodeTable = Schema.decodeUnknownEffect(Schema.fromJsonString(RefreshedPriceTable))

/** Reads the refreshed price table, or null when there is none or it cannot be read. */
export const readRefreshedPrices = (
	bucket: Pick<Cloudflare.R2.ReadBucketClient, "get">,
	runtime: RuntimeContext["Service"],
): Effect.Effect<RefreshedPriceTable | null> =>
	Effect.gen(function* () {
		const object = yield* bucket.get(REFRESHED_PRICES_KEY)
		return object === null ? null : yield* decodeTable(yield* object.text())
	}).pipe(
		Effect.provideService(RuntimeContext, runtime),
		Effect.catchCause((cause) =>
			Effect.as(Effect.logWarning("The refreshed price table could not be read", cause), null),
		),
	)
