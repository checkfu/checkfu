import * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import { EnvironmentBuild } from "@checkfu/sdk/Schemas"
import { failure } from "./Errors.ts"
import { writeStderrLine } from "./TerminalOutput.ts"

const isToolCheck = Schema.is(
	Schema.Struct({
		checked: Schema.Int,
		problems: Schema.Array(Schema.Struct({ node: Schema.String, problem: Schema.String })),
	}),
)
const isTest = Schema.is(
	Schema.Struct({
		verdict: Schema.String,
		steps: Schema.Array(Schema.Struct({ node: Schema.String, type: Schema.String })),
		error: Schema.NullOr(Schema.Struct({ type: Schema.String, message: Schema.String })),
	}),
)

const isBuild = Schema.is(EnvironmentBuild)

/** Ends a command as its answer says: with exit code 1 when a check found a fault or a build failed. */
export const endWithCheck = Effect.fnUntraced(function* (
	command: string,
	payload: unknown,
	answer: unknown,
) {
	if (command === "environments rebuild" && isBuild(answer) && answer.state === "failed") {
		return yield* failure(
			`The setup failed (${answer.error_code}). log_tail holds the end of its output.`,
		)
	}
	if (command === "automations test-tools" && isToolCheck(answer)) {
		const { checked, problems } = answer
		if (problems.length > 0) {
			return yield* failure(
				`${problems.length} of ${checked} tools cannot be used. ${problems.map(({ node, problem }) => `${node}: ${problem}`).join(" ")}`,
			)
		}
	}
	if (command === "automations test" && isTest(answer)) {
		const { verdict, steps, error } = answer
		const last = steps.at(-1)
		if (verdict === "failed") {
			return yield* failure(
				`The test failed${last === undefined ? "" : ` at step ${last.node}`}${error === null ? "." : `: ${error.type}: ${error.message}`}`,
			)
		}
		// A preview of one step shows what the step would do, so stopping there is its answer.
		if (verdict === "waiting" && last !== undefined && !Predicate.hasProperty(payload, "step")) {
			yield* writeStderrLine(
				`The test stopped at step ${last.node} (${last.type}), which a test does not run. Nothing after it was checked.${
					last.type === "code"
						? " With --automation-id of a saved automation, a test runs scripts that declare no tools."
						: ""
				}`,
			)
		}
	}
})
