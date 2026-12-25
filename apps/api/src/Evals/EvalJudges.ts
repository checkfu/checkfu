import { DEFAULT_DECIDE_MODEL, Judgment, WorkflowCode } from "@checkfu/domain/Automation"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { JsonReplyGrader } from "../Http/ToolSchemas.ts"
import type { DecisionSpend } from "../Judgment/DecisionSpend.ts"
import { JUDGMENT_REQUEST_REFUSED } from "../Judgment/SystemOne.ts"
import type { EvalJudges, GradedReply, Judged } from "./EvalGrading.ts"

/** How long a code grader's script runs when its grader names no timeout. */
const DEFAULT_CODE_GRADER_SECONDS = 5
/** A rubric passes when the decision model answers yes with at least this probability. */
const RUBRIC_PASS_AT = 0.5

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

const later: Judged = { _tag: "Later" }

/**
 * The judges of one case of an eval run: the decision model answers a rubric, the workflow sandbox runs a
 * code grader, and the session host Worker checks a reply against a JSON Schema. A refusal that may pass is asked again on the next read; one that will not fails the grader.
 */
export const makeEvalJudges = Effect.gen(function* () {
	const judgment = yield* Judgment
	const sandbox = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowCode))
	const checkJson = yield* JsonReplyGrader
	return (workspaceId: WorkspaceId, callId: string, spend: DecisionSpend): EvalJudges => ({
		rubric: (grader, reply: GradedReply) =>
			Effect.gen(function* () {
				const admission = yield* spend.admission
				if (admission !== "open" && admission !== "guarded") {
					return later
				}
				const model = grader.model ?? DEFAULT_DECIDE_MODEL
				const asked = yield* Effect.result(
					judgment.ask({
						node: "rubric",
						model,
						state: JSON.stringify(reply),
						question: { type: "yes_no", ask: grader.rubric },
						...(grader.provider_credential_id === undefined
							? {}
							: { provider_credential_id: grader.provider_credential_id }),
					}),
				)
				if (Result.isFailure(asked)) {
					const error = asked.failure
					return error.unrecoverable || error.error_type === JUDGMENT_REQUEST_REFUSED
						? graded("rubric", false, error.message)
						: later
				}
				yield* spend.record(model, asked.success.input_tokens ?? 0)
				const yes = asked.success.probabilities[0] ?? 0
				return graded(
					"rubric",
					yes >= RUBRIC_PASS_AT,
					`The decision model answered no (yes at ${yes.toFixed(2)}).`,
				)
			}),
		json: (grader, reply: GradedReply) =>
			checkJson(reply.reply, grader.schema).pipe(
				Effect.map((grade) =>
					grade.status === "valid"
						? graded("json_schema", true, null)
						: graded("json_schema", false, grade.errors.join("; ")),
				),
				Effect.catchTag("JsonReplyUngradable", () => Effect.succeed(later)),
			),
		code: (grader, reply: GradedReply) =>
			sandbox === undefined
				? Effect.succeed(graded("code", false, "The script sandbox is unavailable."))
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
										: later,
								),
							),
						),
	})
})
