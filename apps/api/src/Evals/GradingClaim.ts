import type { EvalGrade } from "@checkfu/sdk/Api"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Semaphore from "effect/Semaphore"
import type { EvalJudges, Judged } from "./EvalGrading.ts"
import { encodeEvalCaseLaunches } from "./EvalStorage.ts"
import type { EvalCaseLaunch } from "./EvalStorage.ts"

/** The grades of a case: of every grader, or of the first ones while a later one is still to answer. */
type CaseGrading =
	| { readonly grades: ReadonlyArray<EvalGrade> }
	| { readonly answered: ReadonlyArray<EvalGrade>; readonly waiting_reason?: string }

export const withGrading = (
	{
		answered: _,
		grading_until: __,
		waiting_reason: ___,
		...launch
	}: Extract<EvalCaseLaunch, { _tag: "Started" }>,
	grading: CaseGrading,
): EvalCaseLaunch => ({ ...launch, ...grading })

const CLAIM_MS = 120_000
/** Longer than a judge takes to answer one question, its retries included. */
const QUESTION_MS = 60_000

/**
 * One pass's hold on a run's paid graders. Each write names the text it replaces, so once another pass
 * has written, this one neither writes nor asks.
 */
export const makeGradingClaim = (input: {
	readonly launches: ReadonlyArray<EvalCaseLaunch>
	readonly stored: string
	readonly write: (before: string, after: string) => Effect.Effect<boolean>
}) => {
	const lock = Semaphore.makeUnsafe(1)
	let launches = input.launches
	let stored = input.stored
	let until = 0
	let held = true

	const write = (next: ReadonlyArray<EvalCaseLaunch>) =>
		Effect.gen(function* () {
			if (!held) {
				return false
			}
			const after = encodeEvalCaseLaunches(next)
			held = yield* input.write(stored, after)
			if (held) {
				launches = next
				stored = after
			}
			return held
		})
	const claimed = (next: ReadonlyArray<EvalCaseLaunch>) =>
		Effect.gen(function* () {
			const claimUntil = (yield* Clock.currentTimeMillis) + CLAIM_MS
			const written = yield* write(
				next.map((launch) =>
					launch._tag === "Started" && launch.grades === undefined
						? { ...launch, grading_until: claimUntil }
						: launch,
				),
			)
			if (written) {
				until = claimUntil
			}
			return written
		})
	const hold = lock.withPermits(1)(
		Effect.gen(function* () {
			return held && until - (yield* Clock.currentTimeMillis) < QUESTION_MS
				? yield* claimed(launches)
				: held
		}),
	)
	const later: Judged = { _tag: "Later", reason: null }
	const whileHeld = (ask: Effect.Effect<Judged>) =>
		Effect.flatMap(hold, (mine) => (mine ? ask : Effect.succeed(later)))

	return {
		/** False when another pass is grading the run. */
		take: Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis
			const taken = launches.some(
				(launch) => launch._tag === "Started" && (launch.grading_until ?? 0) > now,
			)
			return taken ? false : yield* lock.withPermits(1)(claimed(launches))
		}),
		judges: (judges: EvalJudges): EvalJudges => ({
			...judges,
			rubric: (grader, reply) => whileHeld(judges.rubric(grader, reply)),
			code: (grader, reply) => whileHeld(judges.code(grader, reply)),
		}),
		/** Stores the grades a case has so far, so a pass that stops does not have them asked for again. */
		keep: (caseId: string, grading: CaseGrading) =>
			lock.withPermits(1)(
				Effect.suspend(() =>
					claimed(
						launches.map((launch) =>
							launch._tag === "Started" && launch.case_id === caseId
								? withGrading(launch, grading)
								: launch,
						),
					),
				),
			),
		/** Stores how the pass left every case and lets the next pass in. */
		release: (next: ReadonlyArray<EvalCaseLaunch>) =>
			lock.withPermits(1)(
				Effect.suspend(() =>
					write(
						next.map((launch) => {
							if (launch._tag === "Refused") {
								return launch
							}
							const { grading_until: _, ...rest } = launch
							return rest
						}),
					),
				),
			),
	}
}
