import type { ModelUsage } from "../Protocol/SessionFields.ts"
import type { HarnessTurnOutcome } from "./TurnContract.ts"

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
		"This session's model credential is no longer available. Choose an active one for the agent, or for the workspace's default model if the agent uses it, and start a new session.",
	)
