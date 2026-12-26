import { DEFAULT_DECIDE_MODEL, Judgment, WorkflowCode } from "@checkfu/domain/Automation"
import type { EvalGrader } from "@checkfu/sdk/Api"
import { cloudflareDecisionModel } from "@checkfu/sdk/Schemas"
import type { ProviderCredentialId, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { ProviderCredentialRegistry } from "../Connection/ProviderCredentialRegistry.ts"
import { requireDecisionModels } from "../Http/AutomationGraphValidation.ts"
import { reject } from "../Http/HttpHelpers.ts"
import { JsonReplyGrader } from "../Http/ToolSchemas.ts"
import type { BudgetedJudgment } from "../Judgment/BudgetedJudgment.ts"
import { JUDGMENT_CREDENTIAL_REJECTED, JUDGMENT_REQUEST_REFUSED } from "../Judgment/SystemOne.ts"
import type { EvalJudges, GradedReply, Judged } from "./EvalGrading.ts"

/** How long a code grader's script runs when its grader names no timeout. */
const DEFAULT_CODE_GRADER_SECONDS = 5
/** A rubric passes when the decision model answers yes with at least this probability. */
const RUBRIC_PASS_AT = 0.5
const NO_SANDBOX = "The script sandbox is unavailable."

const ScriptVerdict = Schema.Union([
	Schema.Boolean,
	Schema.Struct({ passed: Schema.Boolean, reason: Schema.optionalKey(Schema.String) }),
])
const decodeScriptVerdict = Schema.decodeUnknownOption(ScriptVerdict)

const graded = (
	type: "rubric" | "code" | "json_schema",
	passed: boolean,
	reason: string | null,
): Judged => ({
	_tag: "Graded",
	grade: { type, passed, reason: passed ? null : reason },
})

const later = (reason: string): Judged => ({ _tag: "Later", reason })

/** Refuses graders that nothing on this deployment can answer, so that no case runs for a grade it cannot get. */
export const requireEvalJudges = Effect.fnUntraced(function* (
	graders: ReadonlyArray<EvalGrader>,
	workspaceId: WorkspaceId,
) {
	if (
		graders.some(({ type }) => type === "code") &&
		Option.isNone(yield* Effect.serviceOption(WorkflowCode))
	) {
		return yield* reject(503, NO_SANDBOX)
	}
	yield* requireDecisionModels(
		graders.flatMap((grader, index) =>
			grader.type === "rubric"
				? [
						{
							id: `graders[${index}]`,
							credential: grader.provider_credential_id,
							gatewayModel: cloudflareDecisionModel(grader.model ?? DEFAULT_DECIDE_MODEL),
						},
					]
				: [],
		),
		workspaceId,
	)
})

/**
 * The judges of one case of an eval run: the decision model answers a rubric, the workflow sandbox runs a
 * code grader, and the session host Worker checks a reply against a JSON Schema. A refusal that may pass, or that a
 * repaired key ends, is asked again. One that will not pass fails the grader, and so does an answer that cannot be used.
 */
export const makeEvalJudges = Effect.fnUntraced(function* (budgeted: BudgetedJudgment) {
	const judgment = yield* Judgment
	const sandbox = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowCode))
	const checkJson = yield* JsonReplyGrader
	const credentials = yield* ProviderCredentialRegistry
	const isDeleted = (id: ProviderCredentialId, workspaceId: WorkspaceId) =>
		credentials === null
			? Effect.succeed(false)
			: credentials.getProviderCredential(id, workspaceId).pipe(
					Effect.map((record) => record === null),
					Effect.catchCause(() => Effect.succeed(false)),
				)
	return (workspaceId: WorkspaceId, callId: string): EvalJudges => ({
		rubric: (grader, reply: GradedReply) =>
			budgeted(judgment, workspaceId)
				.ask({
					node: "rubric",
					model: grader.model ?? DEFAULT_DECIDE_MODEL,
					state: JSON.stringify(reply),
					question: { type: "yes_no", ask: grader.rubric },
					...(grader.provider_credential_id === undefined
						? {}
						: { provider_credential_id: grader.provider_credential_id }),
				})
				.pipe(
					Effect.map(({ probabilities }) => {
						const yes = probabilities[0] ?? 0
						return graded(
							"rubric",
							yes >= RUBRIC_PASS_AT,
							`The decision model answered no (yes at ${yes.toFixed(2)}).`,
						)
					}),
					Effect.catch((error) =>
						Effect.gen(function* () {
							// With `usage` the model answered and the question was billed: asked again, it bills again.
							if (error.error_type === JUDGMENT_REQUEST_REFUSED || error.usage !== undefined) {
								return graded("rubric", false, error.message)
							}
							const credential = grader.provider_credential_id
							return error.error_type === JUDGMENT_CREDENTIAL_REJECTED &&
								credential !== undefined &&
								(yield* isDeleted(credential, workspaceId))
								? graded(
										"rubric",
										false,
										`The saved credential ${credential} was deleted. Name another in the grader and start a new run.`,
									)
								: later(error.message)
						}),
					),
				),
		json: (grader, reply: GradedReply) =>
			checkJson(reply.reply, grader.schema).pipe(
				Effect.map((grade) =>
					grade.status === "valid"
						? graded("json_schema", true, null)
						: graded("json_schema", false, grade.errors.join("; ")),
				),
				Effect.catchTag("JsonReplyUngradable", () =>
					Effect.succeed(later("The JSON Schema check is unavailable.")),
				),
			),
		code: (grader, reply: GradedReply) =>
			sandbox === undefined
				? Effect.succeed(graded("code", false, NO_SANDBOX))
				: sandbox
						.run({
							call_id: callId,
							workspace_id: workspaceId,
							request: {
								script: grader.script,
								timeout: grader.timeout ?? DEFAULT_CODE_GRADER_SECONDS,
								input: { trigger: { ...reply }, nodes: {} },
							},
						})
						.pipe(
							Effect.map(({ output }) => {
								const verdict = Option.getOrUndefined(decodeScriptVerdict(output))
								if (verdict === undefined) {
									return graded(
										"code",
										false,
										"The script returned neither true, false nor { passed, reason }.",
									)
								}
								return typeof verdict === "boolean"
									? graded("code", verdict, "The script returned false.")
									: graded("code", verdict.passed, verdict.reason ?? "The script did not pass it.")
							}),
							Effect.catch((error) =>
								Effect.succeed(
									error.unrecoverable || error.error_type !== "code_unavailable"
										? graded("code", false, error.message)
										: later(error.message),
								),
							),
						),
	})
})
