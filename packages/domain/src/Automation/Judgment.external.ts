import * as Domain from "@alchemy.run/domain"
import {
	AutomationId,
	AutomationNodeId,
	AutomationQuestion,
	ProviderCredentialId,
} from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { ErrorMessage, ErrorType, PositiveInt } from "../Session/SessionTypes.ts"

export const JUDGMENT_UNAVAILABLE = "judgment_unavailable"

export const JudgmentRefused = Schema.TaggedStruct("JudgmentRefused", {
	error_type: ErrorType,
	message: ErrorMessage,
	unrecoverable: Schema.Boolean,
})
export type JudgmentRefused = typeof JudgmentRefused.Type

export class Judgment extends Domain.ExternalSystem("Judgment", {
	ask: {
		args: {
			automation_id: AutomationId,
			run: PositiveInt,
			node: AutomationNodeId,
			model: Schema.String,
			provider_credential_id: Schema.NullOr(ProviderCredentialId),
			state: Schema.String,
			question: AutomationQuestion,
		},
		success: { probabilities: Schema.Array(Schema.Finite) },
		error: [JudgmentRefused],
	},
}) {}

export const JudgmentUnresolved: typeof Judgment.Service = {
	ask: () =>
		Effect.fail(
			JudgmentRefused.make({
				error_type: JUDGMENT_UNAVAILABLE,
				message: "This deployment has no decision model.",
				unrecoverable: true,
			}),
		),
}
