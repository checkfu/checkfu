import { AutomationId } from "./Automation.id.ts"
import * as Domain from "@alchemy.run/domain"
import { AutomationNodeId, AutomationQuestion, ProviderCredentialId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { ErrorMessage, ErrorType, NonNegativeInt, PositiveInt } from "../Session/SessionTypes.ts"

export const JUDGMENT_UNAVAILABLE = "judgment_unavailable"

export const JudgmentRefused = Schema.TaggedStruct("JudgmentRefused", {
	error_type: ErrorType,
	message: ErrorMessage,
	unrecoverable: Schema.Boolean,
})
export type JudgmentRefused = typeof JudgmentRefused.Type

const questionInput = {
	automation_id: Schema.optionalKey(AutomationId),
	run: Schema.optionalKey(PositiveInt),
	node: AutomationNodeId,
	model: Schema.String,
	state: Schema.String,
	provider_credential_id: Schema.optionalKey(ProviderCredentialId),
}

export const JudgmentBatchAnswer = Schema.Struct({
	probabilities: Schema.Record(AutomationNodeId, Schema.Array(Schema.Finite)),
	input_tokens: Schema.optionalKey(NonNegativeInt),
})
export type JudgmentBatchAnswer = typeof JudgmentBatchAnswer.Type

export class Judgment extends Domain.ExternalSystem("Judgment", {
	ask: {
		args: {
			...questionInput,
			question: AutomationQuestion,
		},
		success: {
			probabilities: Schema.Array(Schema.Finite),
			input_tokens: Schema.optionalKey(NonNegativeInt),
		},
		error: [JudgmentRefused],
	},
	askMany: {
		args: { ...questionInput, questions: Schema.Record(AutomationNodeId, AutomationQuestion) },
		success: JudgmentBatchAnswer.fields,
		error: [JudgmentRefused],
	},
}) {}

const unresolved = () =>
	Effect.fail(
		JudgmentRefused.make({
			error_type: JUDGMENT_UNAVAILABLE,
			message: "This deployment has no decision model.",
			unrecoverable: true,
		}),
	)
export const JudgmentUnresolved: typeof Judgment.Service = {
	ask: unresolved,
	askMany: unresolved,
}
