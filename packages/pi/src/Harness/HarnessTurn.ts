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

export const unavailableModelCredential = (credentialId: string | undefined) =>
	failedHarnessTurn(
		"model_credential_unavailable",
		`Model credential ${credentialId} is no longer available. Choose an active one for the agent, or for the workspace's default model if the agent uses it, then start a new session or move this one to the new agent version (agent_version in POST /v1/sessions/{session_id}). A session or profile that names an older version still gets the old credential.`,
	)
