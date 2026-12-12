import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type { HarnessCallFailed } from "../HarnessCall.ts"

export const CLOUDFLARE_DECISION_MESSAGE =
	"Configure a Cloudflare AI Gateway for this deployment to use its decision models."

const DecisionInput = Schema.Struct({ state: Schema.String, questions: Schema.JsonObject })
export type CloudflareDecisionInput = typeof DecisionInput.Type

const DecisionResponse = Schema.Struct({ status: Schema.Int, text: Schema.String })

export const CloudflareDecisionCalls = {
	cloudflareDecisionAvailable: { args: Schema.Tuple([]), result: Schema.Boolean },
	dispatchCloudflareDecision: {
		args: Schema.Tuple([Schema.NonEmptyString, DecisionInput]),
		result: Schema.NullOr(DecisionResponse),
	},
} as const

export const CloudflareDecisionGateway = Context.Reference<{
	readonly available: Effect.Effect<boolean, HarnessCallFailed>
	readonly dispatch: (
		model: string,
		input: CloudflareDecisionInput,
	) => Effect.Effect<typeof DecisionResponse.Type | null, HarnessCallFailed>
}>("@checkfu/api/Judgment/CloudflareDecisionGateway", {
	defaultValue: () => ({ available: Effect.succeed(false), dispatch: () => Effect.succeed(null) }),
})
