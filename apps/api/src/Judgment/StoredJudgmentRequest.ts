import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import {
	SYSTEM_ONE_ATTEMPT_TIMEOUT_MS,
	SYSTEM_ONE_URL,
} from "../Connection/ProviderCredentialRegistry.ts"

const OPENROUTER_DECISIONS_URL = "https://openrouter.ai/api/alpha/decisions"
const decodeDecisionBody = Schema.decodeOption(Schema.fromJsonString(Schema.JsonObject))

export const storedJudgmentRequest = (
	provider: "openrouter" | "typesafe",
	body: string,
): Result.Result<Request, Response> => {
	let endpoint = SYSTEM_ONE_URL
	let requestBody = body
	if (provider === "openrouter") {
		endpoint = OPENROUTER_DECISIONS_URL
		const input = Option.getOrUndefined(decodeDecisionBody(body))
		if (input === undefined || typeof input.model !== "string") {
			return Result.fail(new Response("A decision model ID is required.", { status: 400 }))
		}
		if (input.model === "jev-latest") {
			requestBody = JSON.stringify({ ...input, model: "~typesafe/jev-latest" })
		}
	}
	return Result.succeed(
		new Request(endpoint, {
			method: "POST",
			redirect: "manual",
			headers: { "content-type": "application/json" },
			body: requestBody,
			signal: AbortSignal.timeout(SYSTEM_ONE_ATTEMPT_TIMEOUT_MS),
		}),
	)
}
