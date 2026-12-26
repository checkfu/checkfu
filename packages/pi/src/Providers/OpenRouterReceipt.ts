import type { AssistantMessage, StreamOptions } from "@earendil-works/pi-ai"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { readProviderBody } from "./FailedResponse.ts"
import { DEFAULT_OPENROUTER_BASE_URL } from "./Providers.ts"
import { PLACEHOLDER_SDK_API_KEY } from "./RuntimeAuth.ts"

const receipt = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			data: Schema.Struct({
				id: Schema.String,
				is_byok: Schema.Literal(false),
				total_cost: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
			}),
		}),
	),
)

/** A direct OpenRouter request can recover the price without repeating the generation. */
export const recoverOpenRouterCost = async (
	message: AssistantMessage,
	baseUrl: string,
	options: StreamOptions | undefined,
	transport: typeof fetch | undefined,
) => {
	const id = message.responseId
	const key = options?.apiKey
	if (
		message.provider !== "openrouter" ||
		baseUrl !== DEFAULT_OPENROUTER_BASE_URL ||
		message.usage.cost.totalFromProvider === true ||
		!key ||
		key === PLACEHOLDER_SDK_API_KEY ||
		!id ||
		!/^gen-[\w-]{1,128}$/u.test(id) ||
		options?.signal?.aborted
	) {
		return
	}
	try {
		const timeout = AbortSignal.timeout(1000)
		const send = options?.fetch ?? transport ?? globalThis.fetch
		const response = await send(DEFAULT_OPENROUTER_BASE_URL + "/generation?id=" + id, {
			method: "GET",
			headers: { Authorization: "Bearer " + key },
			redirect: "error",
			signal: options?.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
		})
		if (!response.ok) {
			await response.body?.cancel()
			return
		}
		const body = await readProviderBody(response.body)
		const value = Option.getOrUndefined(receipt(body))
		if (value?.data.id === id) {
			message.usage.cost.total = value.data.total_cost
			message.usage.cost.totalFromProvider = true
		}
	} catch {
		// An unavailable receipt leaves the existing pricing policy in effect.
	}
}
