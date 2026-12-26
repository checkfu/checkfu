import type { AutomationId } from "./Automation.id.ts"
import type {
	AutomationNodeId,
	AutomationQuestion,
	ProviderCredentialId,
} from "@checkfu/sdk/Schemas"
import { AutomationNodeId as AutomationNodeIdSchema } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { ErrorMessage, ErrorType, NonNegativeInt } from "../Session/SessionTypes.ts"

export const JUDGMENT_UNAVAILABLE = "judgment_unavailable"

export const JudgmentRefused = Schema.TaggedStruct("JudgmentRefused", {
	error_type: ErrorType,
	message: ErrorMessage,
	unrecoverable: Schema.Boolean,
	/** Present when the decision model answered, so the question was billed: empty when the tokens it read are not known. */
	usage: Schema.optionalKey(Schema.Struct({ input_tokens: Schema.optionalKey(NonNegativeInt) })),
})
export type JudgmentRefused = typeof JudgmentRefused.Type

const JudgmentBatchAnswer = Schema.Struct({
	probabilities: Schema.Record(AutomationNodeIdSchema, Schema.Array(Schema.Finite)),
	input_tokens: Schema.optionalKey(NonNegativeInt),
})
type JudgmentBatchAnswer = typeof JudgmentBatchAnswer.Type

/** Named by the published type of `makeEvalJudges`. @public */
export interface JudgmentQuestionInput {
	readonly automation_id?: AutomationId
	readonly run?: number
	readonly node: AutomationNodeId
	readonly model: string
	readonly state: string
	readonly provider_credential_id?: ProviderCredentialId
}

export interface JudgmentService {
	readonly ask: (
		args: JudgmentQuestionInput & { readonly question: AutomationQuestion },
	) => Effect.Effect<
		{ readonly probabilities: ReadonlyArray<number>; readonly input_tokens?: number },
		JudgmentRefused
	>
	readonly askMany: (
		args: JudgmentQuestionInput & {
			readonly questions: Readonly<Record<AutomationNodeId, AutomationQuestion>>
		},
	) => Effect.Effect<JudgmentBatchAnswer, JudgmentRefused>
}

export class Judgment extends Context.Service<Judgment, JudgmentService>()(
	"@checkfu/domain/Judgment",
) {
	static readonly toLayer = <E, R>(impl: Effect.Effect<JudgmentService, E, R>) =>
		Layer.effect(Judgment, impl)
}

const unresolved = () =>
	Effect.fail(
		JudgmentRefused.make({
			error_type: JUDGMENT_UNAVAILABLE,
			message: "This deployment has no decision model.",
			unrecoverable: true,
		}),
	)
export const JudgmentUnresolved: JudgmentService = {
	ask: unresolved,
	askMany: unresolved,
}
