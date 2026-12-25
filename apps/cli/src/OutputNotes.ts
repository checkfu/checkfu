import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Stdio from "effect/Stdio"
import { COMMAND } from "./Invocation.ts"
import { RootCommand } from "./RootCommand.ts"
import { escapeTerminalControlCharacters, writeStderrLine } from "./TerminalOutput.ts"

const isPage = Schema.is(Schema.Struct({ data: Schema.Array(Schema.Unknown) }))
const isSpendBudget = Schema.is(
	Schema.Struct({
		type: Schema.Literal("budget"),
		name: Schema.String,
		metric: Schema.Literal("total_spend_micro_usd"),
		soft_limit: Schema.Finite,
		hard_limit: Schema.Finite,
		spent_units: Schema.Finite,
	}),
)

/** An amount in dollars, with the digits a limit of a few millionths needs. */
const usd = (micros: number): string =>
	(micros / 1_000_000).toLocaleString("en-US", {
		style: "currency",
		currency: "USD",
		maximumFractionDigits: 6,
	})

/** The dollars of the budgets in an answer, for a person who reads millionths in a terminal. */
const writeBudgetDollars = (answer: unknown) =>
	Effect.gen(function* () {
		const root = yield* RootCommand
		const stdio = yield* Stdio.Stdio
		if ((root.format !== "auto" && root.format !== "pretty") || !(yield* stdio.stdoutIsTerminal)) {
			return
		}
		for (const budget of isPage(answer) ? answer.data : [answer]) {
			if (isSpendBudget(budget)) {
				yield* writeStderrLine(
					`${escapeTerminalControlCharacters(budget.name)}: ${usd(budget.spent_units)} used of ${usd(budget.hard_limit)}, warning at ${usd(budget.soft_limit)}.`,
				)
			}
		}
	})

/** What a person can misread in an answer, on stderr, so that stdout stays the answer. */
export const writeOutputNotes = (
	command: string,
	query: Readonly<Record<string, string | ReadonlyArray<string>>>,
	answer: unknown,
) =>
	Effect.gen(function* () {
		if (command.startsWith("budgets ")) {
			yield* writeBudgetDollars(answer)
		}
		if (
			(command === "automation-runs list" || command === "automations:runs list") &&
			query.status === "failed" &&
			query.outcome === undefined &&
			query.page === undefined &&
			isPage(answer) &&
			answer.data.length === 0
		) {
			yield* writeStderrLine(
				`A run whose agent's turn failed keeps the status started. ${COMMAND} automation-runs list --outcome failed finds it.`,
			)
		}
	})
