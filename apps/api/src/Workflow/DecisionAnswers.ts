import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

const KEPT_QUESTIONS = 3

const DecisionLabel = Schema.Struct({
	run: Schema.Finite,
	expected_exit: Schema.String,
})
export type DecisionLabel = typeof DecisionLabel.Type

const decodeLabels = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(DecisionLabel)))

export const parseDecisionLabels = (raw: string | null): ReadonlyArray<DecisionLabel> =>
	raw === null ? [] : Option.getOrElse(decodeLabels(raw), () => [])

/** By run number, each answer's probabilities by name: the options of a question can change places. */
const RunAnswers = Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Finite))
export type RunAnswers = typeof RunAnswers.Type

const DecisionAnswers = Schema.Struct({
	/** By question, the one asked last at the end. */
	questions: Schema.Record(Schema.String, RunAnswers),
	/** Labelled runs whose contents were deleted: an answer still under way for one is not kept. */
	erased: Schema.Array(Schema.Finite),
})
type DecisionAnswers = typeof DecisionAnswers.Type

const decodeAnswers = Schema.decodeUnknownOption(Schema.fromJsonString(DecisionAnswers))

const ANSWERS_PREFIX = "answers:"

/** The row beside a step's labels that holds what the model answered for them. */
export const decisionAnswersKey = (decisionKey: string): string => `${ANSWERS_PREFIX}${decisionKey}`

export const isDecisionAnswersKey = (key: string): boolean => key.startsWith(ANSWERS_PREFIX)

export const parseDecisionAnswers = (raw: string | null): DecisionAnswers =>
	Option.getOrElse(raw === null ? Option.none() : decodeAnswers(raw), () => ({
		questions: {},
		erased: [],
	}))

/** Keeps answers only of runs that have a label and still have their contents. */
export const keepLabelledAnswers = (
	{ questions, erased }: DecisionAnswers,
	labels: ReadonlyArray<DecisionLabel>,
): DecisionAnswers => {
	const labelled = new Set(labels.map(({ run }) => run))
	const gone = new Set(erased)
	return {
		questions: Object.fromEntries(
			Object.entries(questions).map(([question, answers]) => [
				question,
				Object.fromEntries(
					Object.entries(answers).filter(
						([run]) => labelled.has(Number(run)) && !gone.has(Number(run)),
					),
				),
			]),
		),
		erased: [...gone].filter((run) => labelled.has(run)),
	}
}

export const addDecisionAnswers = (
	{ questions, erased }: DecisionAnswers,
	question: string,
	answers: RunAnswers,
): DecisionAnswers => {
	const { [question]: known, ...others } = questions
	return {
		questions: Object.fromEntries(
			[...Object.entries(others), [question, { ...known, ...answers }] as const].slice(
				-KEPT_QUESTIONS,
			),
		),
		erased,
	}
}
