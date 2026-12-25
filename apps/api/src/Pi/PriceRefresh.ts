import type * as Cloudflare from "@alchemy.run/cloudflare"
import { providers } from "@checkfu/integrations/providers"
import { catalogPricesBehind } from "@checkfu/pi/usage"
import type { RefreshedPriceTable } from "@checkfu/pi/usage"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as BigDecimal from "effect/BigDecimal"
import * as Config from "effect/Config"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { REFRESHED_PRICES_KEY } from "./RefreshedPrices.ts"

/** Where the deployment refreshes model prices from, if anywhere: off unless its operator sets it. */
const PriceRefreshSource = Schema.Literals(["off", "openrouter"])

/** The variable that turns the price refresh on. */
export const PRICE_REFRESH_ENV = "CHECKFU_PRICE_REFRESH"

/** Reads the deployment's price refresh setting. */
export const priceRefreshSource = Config.schema(PriceRefreshSource, PRICE_REFRESH_ENV).pipe(
	Config.withDefault("off" as const),
)

/** Once a day, at a quiet minute. */
export const PRICE_REFRESH_CRON = "17 3 * * *"

const OPENROUTER_MODELS_URL = `${providers.openrouter.routes["openai-completions"].base_url}/models`

const PerToken = Schema.String
const OpenRouterModels = Schema.Struct({
	data: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			pricing: Schema.Struct({
				prompt: PerToken,
				completion: PerToken,
				input_cache_read: Schema.optionalKey(PerToken),
				input_cache_write: Schema.optionalKey(PerToken),
			}),
		}),
	),
})
type OpenRouterModels = typeof OpenRouterModels.Type

const million = BigDecimal.fromNumberUnsafe(1_000_000)

const perMillion = (perToken: string | undefined): number | undefined => {
	if (perToken === undefined) {
		return 0
	}
	const parsed = BigDecimal.fromString(perToken)
	if (Option.isNone(parsed) || BigDecimal.isNegative(parsed.value)) {
		return undefined
	}
	const rate = BigDecimal.toNumberUnsafe(BigDecimal.multiply(parsed.value, million))
	return Number.isFinite(rate) ? rate : undefined
}

/**
 * The OpenRouter price list as a refreshed price table for the `openrouter` provider. A model whose
 * price is variable or unreadable is left out, so the catalog keeps pricing it.
 */
export const openRouterPriceTable = (
	models: OpenRouterModels,
	refreshedAt: string,
): RefreshedPriceTable => {
	const prices: Record<string, RefreshedPriceTable["prices"][string][string]> = {}
	for (const { id, pricing } of models.data) {
		const input = perMillion(pricing.prompt)
		const output = perMillion(pricing.completion)
		const cacheRead = perMillion(pricing.input_cache_read)
		const cacheWrite = perMillion(pricing.input_cache_write)
		if (
			input !== undefined &&
			output !== undefined &&
			cacheRead !== undefined &&
			cacheWrite !== undefined
		) {
			prices[id] = { input, output, cache_read: cacheRead, cache_write: cacheWrite }
		}
	}
	return { source: "openrouter", refreshed_at: refreshedAt, prices: { openrouter: prices } }
}

/** Fetches the published prices and stores them as the refreshed price table. */
export const refreshPrices = (
	bucket: Pick<Cloudflare.R2.WriteBucketClient, "put">,
	runtime: RuntimeContext["Service"],
) =>
	Effect.gen(function* () {
		const client = yield* HttpClient.HttpClient
		const models = yield* client
			.get(OPENROUTER_MODELS_URL)
			.pipe(
				Effect.flatMap(HttpClientResponse.filterStatusOk),
				Effect.flatMap(HttpClientResponse.schemaBodyJson(OpenRouterModels)),
			)
		const table = openRouterPriceTable(models, DateTime.formatIso(yield* DateTime.now))
		// A model the catalog prices by tier keeps that price, so a table that has moved on is a catalog to update.
		yield* Effect.forEach(
			catalogPricesBehind(table),
			(behind) =>
				Effect.logWarning("The catalog price a model keeps differs from its refreshed price").pipe(
					Effect.annotateLogs(behind),
				),
			{ discard: true },
		)
		yield* bucket
			.put(REFRESHED_PRICES_KEY, JSON.stringify(table), {
				httpMetadata: { contentType: "application/json" },
			})
			.pipe(Effect.provideService(RuntimeContext, runtime))
		return Object.keys(table.prices["openrouter"] ?? {}).length
	})
