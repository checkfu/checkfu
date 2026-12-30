import * as Cloudflare from "@alchemy.run/cloudflare"
import {
	WORKFLOW_MODEL_OUTCOME_UNCONFIRMED,
	WorkflowModel,
	WorkflowModelRefused,
	isWorkflowOutputSchema,
	matchesWorkflowOutputSchema,
} from "@checkfu/domain/Automation"
import type { WorkflowModelService, WorkflowModelUsage } from "@checkfu/domain/Automation"
import { isRefusedUncharged, listedTokenCost, openRouterReplyCost } from "@checkfu/pi/usage"
import {
	MAX_AUTOMATION_DECISION_INPUT_BYTES,
	MAX_AUTOMATION_STORED_OUTPUT_BYTES,
	NonNegativeInt,
} from "@checkfu/sdk/Schemas"
import type { ProviderCredentialId, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { ListedTokenPrice } from "../Connection/ProviderCredentials.ts"
import { SessionHostWorker } from "../Harness/SessionHost.ts"

const responseOf = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			choices: Schema.optionalKey(Schema.Unknown),
			usage: Schema.optionalKey(Schema.Unknown),
		}),
	),
)
const choicesOf = Schema.decodeUnknownOption(
	Schema.Array(
		Schema.Struct({
			finish_reason: Schema.String,
			message: Schema.Struct({ content: Schema.NullOr(Schema.String) }),
		}),
	),
)
const tokensOf = Schema.decodeUnknownOption(
	Schema.Struct({
		prompt_tokens: Schema.optionalKey(NonNegativeInt),
		completion_tokens: Schema.optionalKey(NonNegativeInt),
	}),
)
// Providers disagree on where they state the prompt tokens they read from their cache.
const cachedTokensOf = Schema.decodeUnknownOption(
	Schema.Struct({
		prompt_tokens_details: Schema.optionalKey(
			Schema.NullOr(
				Schema.Struct({
					cached_tokens: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
					cache_write_tokens: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
				}),
			),
		),
		prompt_cache_hit_tokens: Schema.optionalKey(NonNegativeInt),
		cached_tokens: Schema.optionalKey(NonNegativeInt),
	}),
)
const jsonOf = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))
const utf8 = new TextEncoder()
const refuse = (error_type: string, message: string) =>
	WorkflowModelRefused.make({ error_type, message, unrecoverable: false })
const refusedBy = (status: number): string => {
	if (status === 401 || status === 403) {
		return `The model provider refused the credential, or the credential of this step no longer exists (HTTP ${status}). Check the credential.`
	}
	if (status === 402) {
		return "The model provider refused the request for payment reasons (HTTP 402). Check the credit or billing of the provider account."
	}
	if (status === 404) {
		return "The model provider does not have this model (HTTP 404). Check the model of the step."
	}
	if (status === 429) {
		return "The model provider is limiting requests (HTTP 429). Try again later."
	}
	return status >= 500
		? `The model request failed (HTTP ${status}). Try again later. If it keeps failing, check the credential of this step.`
		: `The model provider refused the request (HTTP ${status}). Check the model, prompt and output schema of the step.`
}

// What the provider billed for an answered request: the tokens it reported and the cost it
// stated. A reply that states no cost is priced from its model's listed price: USD per million
// tokens is micro-USD per token.
const usageOf = (usage: unknown, listed: ListedTokenPrice | undefined): WorkflowModelUsage => {
	const tokens = Option.getOrUndefined(tokensOf(usage))
	const stated = openRouterReplyCost(usage).micro_usd
	const cache = Option.getOrUndefined(cachedTokensOf(usage))
	const read =
		cache?.prompt_tokens_details?.cached_tokens ??
		cache?.prompt_cache_hit_tokens ??
		cache?.cached_tokens ??
		0
	const written = cache?.prompt_tokens_details?.cache_write_tokens ?? 0
	const cost =
		stated !== null ||
		listed === undefined ||
		tokens?.prompt_tokens === undefined ||
		tokens.completion_tokens === undefined
			? stated
			: listedTokenCost([
					[listed.input, Math.max(0, tokens.prompt_tokens - read - written)],
					[listed.cache_read ?? listed.input, read],
					[listed.cache_write ?? listed.input, written],
					[listed.output, tokens.completion_tokens],
				])
	return {
		...(tokens?.prompt_tokens === undefined ? {} : { input_tokens: tokens.prompt_tokens }),
		...(tokens?.completion_tokens === undefined ? {} : { output_tokens: tokens.completion_tokens }),
		...(cost === null ? {} : { cost_micro_usd: cost }),
	}
}

export const workflowModelPromptProblem = (prompt: string) =>
	prompt.trim() === "" || utf8.encode(prompt).byteLength > MAX_AUTOMATION_DECISION_INPUT_BYTES
		? refuse("workflow_model_input_invalid", "Render a nonempty model prompt of at most 64 KiB.")
		: undefined

export interface WorkflowModelDispatch {
	readonly dispatch: (
		workspaceId: WorkspaceId,
		providerCredentialId: ProviderCredentialId,
		body: string,
	) => Effect.Effect<
		{
			readonly status: number
			readonly text: string
			readonly outcome_unconfirmed?: boolean
			readonly listed_price?: ListedTokenPrice
		},
		WorkflowModelRefused
	>
}

export const makeAutomationModelService = (deps: WorkflowModelDispatch): WorkflowModelService =>
	WorkflowModel.of({
		complete: Effect.fn(function* ({ workspace_id, request }) {
			const { model, prompt, output_schema, provider_credential_id } = request
			const promptProblem = workflowModelPromptProblem(prompt)
			if (promptProblem !== undefined) {
				return yield* Effect.fail(promptProblem)
			}
			if (output_schema !== undefined && !isWorkflowOutputSchema(output_schema)) {
				return yield* Effect.fail(
					refuse("workflow_model_schema_invalid", "Use a supported workflow output schema."),
				)
			}
			const body = JSON.stringify({
				model,
				messages: [{ role: "user", content: prompt }],
				max_completion_tokens: 2048,
				...(output_schema === undefined
					? {}
					: {
							response_format: {
								type: "json_schema",
								json_schema: { name: "workflow_output", schema: output_schema, strict: true },
							},
						}),
			})
			const response = yield* deps.dispatch(workspace_id, provider_credential_id, body)
			if (response.outcome_unconfirmed === true) {
				return yield* Effect.fail(WORKFLOW_MODEL_OUTCOME_UNCONFIRMED)
			}
			if (response.status !== 200) {
				const refusal = refuse("workflow_model_unavailable", refusedBy(response.status))
				return yield* Effect.fail(
					isRefusedUncharged(response.status)
						? refusal
						: WorkflowModelRefused.make({ ...refusal, usage: {} }),
				)
			}
			const answer = Option.getOrUndefined(responseOf(response.text))
			// An answered request is billed whether or not its reply is used.
			const usage = usageOf(answer?.usage, response.listed_price)
			const refuseBilled = (error_type: string, message: string) =>
				Effect.fail(WorkflowModelRefused.make({ ...refuse(error_type, message), usage }))
			const choice = Option.getOrUndefined(choicesOf(answer?.choices))?.[0]
			if (
				choice?.finish_reason !== "stop" ||
				choice.message.content === null ||
				choice.message.content === ""
			) {
				return yield* refuseBilled(
					"workflow_model_incomplete",
					"The provider did not return a complete model reply.",
				)
			}
			const { content } = choice.message
			if (utf8.encode(content).byteLength > MAX_AUTOMATION_STORED_OUTPUT_BYTES) {
				return yield* refuseBilled(
					"workflow_model_output_too_large",
					"The model reply exceeds 256 KiB.",
				)
			}
			const output = output_schema === undefined ? Option.some(content) : jsonOf(content)
			if (
				output._tag === "None" ||
				(output_schema !== undefined && !matchesWorkflowOutputSchema(output_schema, output.value))
			) {
				return yield* refuseBilled(
					"workflow_model_output_invalid",
					"The model reply does not match the workflow's output schema.",
				)
			}
			if (
				utf8.encode(JSON.stringify(output.value)).byteLength > MAX_AUTOMATION_STORED_OUTPUT_BYTES
			) {
				return yield* refuseBilled(
					"workflow_model_output_too_large",
					"The encoded model reply exceeds 256 KiB.",
				)
			}
			return { output: output.value, ...usage }
		}),
	})

export const AutomationModelLive = WorkflowModel.toLayer(
	Effect.gen(function* () {
		const custody = yield* Cloudflare.Workers.bindWorker(SessionHostWorker)
		return makeAutomationModelService({
			dispatch: (workspaceId, providerCredentialId, body) =>
				custody
					.dispatchWorkflowModel(workspaceId, providerCredentialId, body)
					.pipe(Effect.mapError(() => WORKFLOW_MODEL_OUTCOME_UNCONFIRMED)),
		})
	}),
)
