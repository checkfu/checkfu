import * as Cloudflare from "@alchemy.run/cloudflare"
import {
	WORKFLOW_MODEL_OUTCOME_UNCONFIRMED,
	WorkflowModel,
	WorkflowModelRefused,
} from "@checkfu/domain/Automation/WorkflowModel.external"
import {
	isWorkflowOutputSchema,
	matchesWorkflowOutputSchema,
} from "@checkfu/domain/Automation/WorkflowModelSchema"
import {
	MAX_AUTOMATION_DECISION_INPUT_BYTES,
	MAX_AUTOMATION_STORED_OUTPUT_BYTES,
	NonNegativeInt,
} from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { SessionHostWorker } from "../Harness/SessionHost.ts"

const responseOf = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			choices: Schema.Array(
				Schema.Struct({
					finish_reason: Schema.String,
					message: Schema.Struct({ content: Schema.NullOr(Schema.String) }),
				}),
			),
			usage: Schema.optionalKey(
				Schema.NullOr(
					Schema.Struct({
						prompt_tokens: Schema.optionalKey(NonNegativeInt),
						completion_tokens: Schema.optionalKey(NonNegativeInt),
					}),
				),
			),
		}),
	),
)
const jsonOf = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))
const utf8 = new TextEncoder()
const refuse = (error_type: string, message: string) =>
	WorkflowModelRefused.make({ error_type, message, unrecoverable: false })
const unavailable = refuse(
	"workflow_model_unavailable",
	"The model or its provider credential is unavailable.",
)

export const workflowModelPromptProblem = (prompt: string) =>
	prompt.trim() === "" || utf8.encode(prompt).byteLength > MAX_AUTOMATION_DECISION_INPUT_BYTES
		? refuse("workflow_model_input_invalid", "Render a nonempty model prompt of at most 64 KiB.")
		: undefined

export const AutomationModelLive = WorkflowModel.toLayer(
	Effect.gen(function* () {
		const custody = yield* Cloudflare.Workers.bindWorker(SessionHostWorker)
		return WorkflowModel.of({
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
					provider: {
						allow_fallbacks: false,
						...(output_schema === undefined ? {} : { require_parameters: true }),
					},
					...(output_schema === undefined
						? {}
						: {
								response_format: {
									type: "json_schema",
									json_schema: { name: "workflow_output", schema: output_schema, strict: true },
								},
							}),
				})
				const response = yield* custody
					.dispatchWorkflowModel(workspace_id, provider_credential_id, body)
					.pipe(Effect.mapError(() => WORKFLOW_MODEL_OUTCOME_UNCONFIRMED))
				if (response.outcome_unconfirmed === true) {
					return yield* Effect.fail(WORKFLOW_MODEL_OUTCOME_UNCONFIRMED)
				}
				if (response.status !== 200) {
					return yield* Effect.fail(unavailable)
				}
				const answer = Option.getOrUndefined(responseOf(response.text))
				const choice = answer?.choices[0]
				if (
					choice?.finish_reason !== "stop" ||
					choice.message.content === null ||
					choice.message.content === ""
				) {
					return yield* Effect.fail(
						refuse(
							"workflow_model_incomplete",
							"The provider did not return a complete model reply.",
						),
					)
				}
				const { content } = choice.message
				if (utf8.encode(content).byteLength > MAX_AUTOMATION_STORED_OUTPUT_BYTES) {
					return yield* Effect.fail(
						refuse("workflow_model_output_too_large", "The model reply exceeds 256 KiB."),
					)
				}
				const output = output_schema === undefined ? Option.some(content) : jsonOf(content)
				if (
					output._tag === "None" ||
					(output_schema !== undefined && !matchesWorkflowOutputSchema(output_schema, output.value))
				) {
					return yield* Effect.fail(
						refuse(
							"workflow_model_output_invalid",
							"The model reply does not match the workflow's output schema.",
						),
					)
				}
				if (
					utf8.encode(JSON.stringify(output.value)).byteLength > MAX_AUTOMATION_STORED_OUTPUT_BYTES
				) {
					return yield* Effect.fail(
						refuse("workflow_model_output_too_large", "The encoded model reply exceeds 256 KiB."),
					)
				}
				return {
					output: output.value,
					...(answer?.usage?.prompt_tokens === undefined
						? {}
						: { input_tokens: answer.usage.prompt_tokens }),
					...(answer?.usage?.completion_tokens === undefined
						? {}
						: { output_tokens: answer.usage.completion_tokens }),
				}
			}),
		})
	}),
)
