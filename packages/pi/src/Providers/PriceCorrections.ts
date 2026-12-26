import type { Api, Model } from "@earendil-works/pi-ai"
import { OPENAI_MODELS as LISTED_OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models"

const PRICE_CORRECTION_SOURCE = "developers.openai.com/api/docs/pricing@2026-12-26"

/** Prices that the library lists wrongly, by model ID, for OpenAI's own list and the gateway's. */
export const PRICE_CORRECTIONS = new Map<string, Model<Api>["cost"]>([
	[
		"gpt-5.6-sol",
		{
			input: 5,
			output: 30,
			cacheRead: 0.5,
			cacheWrite: 6.25,
			tiers: [{ inputTokensAbove: 272_000, input: 10, output: 45, cacheRead: 1, cacheWrite: 12.5 }],
		},
	],
])

/** The model with its corrected price, or as it is when its listed price stands. */
export const withCorrectedPrice = <Listed extends Model<Api>>(model: Listed): Listed => {
	const cost = PRICE_CORRECTIONS.get(model.id)
	return cost === undefined ? model : { ...model, cost }
}

/** Where a model's corrected price was read, and when: the source its requests record. */
export const correctedPriceSource = (modelId: string): string | undefined =>
	PRICE_CORRECTIONS.has(modelId) ? PRICE_CORRECTION_SOURCE : undefined

/** The library's OpenAI models at their corrected prices. */
export const OPENAI_MODELS: Readonly<Record<string, Model<Api>>> = Object.fromEntries(
	Object.entries<Model<Api>>(LISTED_OPENAI_MODELS).map(([id, model]) => [
		id,
		withCorrectedPrice(model),
	]),
)
