import type { Api, Model } from "@earendil-works/pi-ai"
import { DEFAULT_ANTHROPIC_BASE_URL, DEFAULT_OPENAI_BASE_URL } from "./Providers.ts"
import { ownProperty } from "./Types.ts"

const MODEL_INPUT_LIMITS = {
	images: { resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4_718_592, jpegQuality: 80 } },
} satisfies Model<Api>["inputLimits"]

const GPT_5_EFFORTS = {
	off: null,
	minimal: "minimal",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: null,
	max: null,
} satisfies Model<Api>["thinkingLevelMap"]

const O_SERIES_EFFORTS = {
	...GPT_5_EFFORTS,
	minimal: null,
} satisfies Model<Api>["thinkingLevelMap"]

const cost = (input: number, output: number, cacheRead: number, cacheWrite = 0) => ({
	input,
	output,
	cacheRead,
	cacheWrite,
})

const openai = (
	id: string,
	facts: Pick<Model<"openai-responses">, "contextWindow" | "maxTokens" | "cost"> &
		Partial<Model<"openai-responses">>,
): Model<"openai-responses"> => ({
	id,
	name: id,
	api: "openai-responses",
	provider: "openai",
	baseUrl: DEFAULT_OPENAI_BASE_URL,
	reasoning: true,
	input: ["text", "image"],
	...facts,
})

const gpt5 = (id: string, price: Model<Api>["cost"]) =>
	openai(id, {
		contextWindow: 128_000,
		maxTokens: 128_000,
		cost: price,
		thinkingLevelMap: GPT_5_EFFORTS,
		compat: { supportsOpenAIGrammarTools: true },
		inputLimits: MODEL_INPUT_LIMITS,
	})

const oSeries = (
	id: string,
	price: Model<Api>["cost"],
	images: Pick<Partial<Model<"openai-responses">>, "input" | "inputLimits">,
) =>
	openai(id, {
		contextWindow: 200_000,
		maxTokens: 100_000,
		cost: price,
		thinkingLevelMap: O_SERIES_EFFORTS,
		...images,
	})

const byId = <M extends Model<Api>>(models: ReadonlyArray<M>): Readonly<Record<string, M>> =>
	Object.fromEntries(models.map((model) => [model.id, model]))

/**
 * Models that left the gateway's list, as it last described them. A session on one keeps its reasoning effort,
 * limits and price for as long as the gateway answers for the model. New agents are refused (`Retirements.ts`).
 */
const DELISTED = {
	openai: byId([
		gpt5("gpt-5", cost(1.25, 10, 0.125)),
		gpt5("gpt-5-mini", cost(0.25, 2, 0.025)),
		gpt5("gpt-5-nano", cost(0.05, 0.4, 0.005)),
		oSeries("o3", cost(2, 8, 0.5), { inputLimits: MODEL_INPUT_LIMITS }),
		oSeries("o3-mini", cost(1.1, 4.4, 0.55), { input: ["text"] }),
		oSeries("o4-mini", cost(1.1, 4.4, 0.275), { inputLimits: MODEL_INPUT_LIMITS }),
		openai("gpt-4.1-nano", {
			contextWindow: 1_000_000,
			maxTokens: 32_768,
			cost: cost(0.1, 0.4, 0.03),
			reasoning: false,
			inputLimits: MODEL_INPUT_LIMITS,
		}),
	]),
	anthropic: byId([
		{
			id: "claude-sonnet-4-5",
			name: "claude-sonnet-4-5",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: DEFAULT_ANTHROPIC_BASE_URL,
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 200_000,
			maxTokens: 64_000,
			cost: cost(3, 15, 0.3, 3.75),
			inputLimits: MODEL_INPUT_LIMITS,
		},
	]),
} satisfies Readonly<Record<string, Readonly<Record<string, Model<Api>>>>>

export const findDelistedGatewayModel = (
	upstream: "openai" | "anthropic",
	modelId: string,
): Model<Api> | undefined => ownProperty<Model<Api>>(DELISTED[upstream], modelId)
