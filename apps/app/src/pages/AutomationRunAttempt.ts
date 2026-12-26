import { Button } from "@checkfu/ui/controls"
import { Effect, Schema } from "effect"
import { Command, UiSchema } from "effect/ui"
import type { Html } from "effect/ui/html"
import { errorMessage, isSignedOut } from "../api.ts"
import { automationRunHistoryEntries, GetAutomation } from "../effect-ui/AutomationReads.ts"
import { CatalogChanged } from "../effect-ui/Collection.ts"
import { SessionsChanged } from "../effect-ui/SessionCache.ts"

/** A request for a run. It keeps its key and scope, so that sending it again cannot start a second run. */
export const RunAttempt = Schema.Struct({
	id: Schema.String,
	key: Schema.String,
	scope: Schema.NullOr(Schema.String),
	input: Schema.optionalKey(Schema.Json),
	replay: Schema.optionalKey(Schema.Struct({ runId: Schema.String, start: Schema.String })),
})
export type AutomationRunAttempt = typeof RunAttempt.Type
export const RunReceipt = Schema.Struct({
	run: Schema.Finite,
	scope: Schema.optionalKey(Schema.String),
})
export const RunRecoveryState = Schema.NullOr(Schema.Literals(["signed-out", "changed-scope"]))
const failure = {
	message: Schema.String,
	signedOut: Schema.Boolean,
	scope: Schema.NullOr(Schema.String),
	scopeChanged: Schema.Boolean,
}
export const runAttemptMessages = { RunQueued: { receipt: RunReceipt }, RunFailed: failure }
const Result = UiSchema.TaggedEnum(runAttemptMessages)
const Failure = Schema.Struct(failure)

/** Only a request that may have arrived is kept, to be sent again or discarded. */
export const afterRunFailure = (
	original: AutomationRunAttempt | null,
	{ message, signedOut, scope, scopeChanged }: typeof Failure.Type,
): {
	readonly runAttempt: AutomationRunAttempt | null
	readonly runRecovery: typeof RunRecoveryState.Type
	readonly error: string | null
} =>
	original === null || scope === null
		? { runAttempt: null, runRecovery: null, error: message }
		: {
				runAttempt: { ...original, scope },
				runRecovery: scopeChanged ? "changed-scope" : signedOut ? "signed-out" : null,
				error: signedOut || scopeChanged ? null : message,
			}

export const rerunButton = <M>(
	h: Html.H<M>,
	{
		run,
		label,
		disabled,
		send,
	}: {
		readonly run: number
		readonly label: string
		readonly disabled: boolean
		readonly send: M
	},
) =>
	Button(h, { size: "sm", variant: "outline" })
		.attr("aria-label", `${label} #${run}`)
		.disabled(disabled)
		.on("click", send)
		.children(label)

export class RunAutomation extends Command.Service<RunAutomation>()("dashboard/RunAutomation", {
	args: RunAttempt,
	success: Result,
	invalidates: ({ id }) => [
		CatalogChanged,
		GetAutomation.entry({ id }),
		...automationRunHistoryEntries(id),
		SessionsChanged,
	],
}) {
	static readonly layer = this.toLayer((attempt) =>
		Effect.promise((signal) =>
			import("../automation-actions.ts").then(
				async ({ runAutomation, automationScopeChanged }) => {
					const outcome = await runAutomation(attempt, signal)
					return outcome._tag === "Saved"
						? Result.RunQueued({ receipt: { run: outcome.value.run, scope: outcome.scope } })
						: Result.RunFailed({
								message: errorMessage(outcome.error),
								signedOut: isSignedOut(outcome.error),
								scope: outcome.scope,
								scopeChanged: automationScopeChanged(outcome.error),
							})
				},
				() =>
					Result.RunFailed({
						message: "Reload the page to run this Automation.",
						signedOut: false,
						scope: attempt.scope,
						scopeChanged: false,
					}),
			),
		),
	)
}
