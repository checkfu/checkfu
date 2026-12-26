import { ApiError, errorMessage, isSignedOut } from "../api.ts"
import { NO_ANSWER } from "../dashboard-fetch.ts"
import { sessionPanels } from "../session-panel-api.ts"
import { answerFailure, sendFailure } from "../session-errors.ts"
import { answerEvent } from "../tool-answers.ts"
import { WriteOutcome } from "./SessionActions.ts"
import type { SessionWrite } from "./SessionActions.ts"
import { sessionMessageBody } from "./SessionImages.ts"

const applyWrite = async (sessionId: string, action: SessionWrite) => {
	switch (action._tag) {
		case "Send":
			return sessionPanels.send(
				sessionId,
				sessionMessageBody(action.text, action.images),
				action.key,
			)
		case "Interrupt":
			return sessionPanels.send(sessionId, { events: [{ type: "user.interrupt" }] }, action.key)
		case "Answer":
			return sessionPanels.send(
				sessionId,
				{
					events: [
						answerEvent(action.id, action.kind, action.value, action.failed, action.selection),
					],
				},
				action.key,
			)
		case "Rename":
			return sessionPanels.rename(sessionId, action.title)
		case "Archive":
			return sessionPanels.archive(sessionId)
	}
}

export const writeSession = async (
	sessionId: string,
	action: SessionWrite,
): Promise<typeof WriteOutcome.Type> => {
	try {
		await applyWrite(sessionId, action)
		return WriteOutcome.Saved()
	} catch (error) {
		const problem =
			action._tag === "Answer"
				? answerFailure(error)
				: action._tag === "Send"
					? sendFailure(error)
					: error
		return WriteOutcome.Refused({
			error:
				error instanceof ApiError && error.type === null && error.status >= 500
					? NO_ANSWER
					: errorMessage(problem),
			signedOut: isSignedOut(error),
			settled: action._tag === "Answer" && error instanceof ApiError && error.status === 409,
		})
	}
}
