import type { ModelUsage } from "../Protocol/SessionFields.ts"
import type { HarnessTurnOutcome } from "./TurnContract.ts"

export const interruptedTurn = {
	ok: false,
	error: { _tag: "TurnInterrupted" },
} as const satisfies HarnessTurnOutcome

export const failedHarnessTurn = (
	error_type: string,
	message: string,
	terminal = false,
	model_usage?: ModelUsage,
): Extract<HarnessTurnOutcome, { readonly ok: false }> => ({
	ok: false,
	error: {
		_tag: "TurnFailed",
		error_type,
		message,
		terminal,
		...(model_usage === undefined ? {} : { model_usage }),
	},
})

export const unavailableModelCredential = () =>
	failedHarnessTurn(
		"model_credential_unavailable",
		"This session's model credential is no longer available. Choose an active model credential on the agent and start a new session.",
	)

export const rejectedModelCredential = (usage?: ModelUsage) =>
	failedHarnessTurn(
		"model_credential_rejected",
		"The model provider rejected the credential. Choose an active credential on the Agent and start a new Session, or update the deployment's provider key.",
		false,
		usage,
	)
