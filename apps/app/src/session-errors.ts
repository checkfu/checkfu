import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { ApiError, errorMessage } from "./api.ts"

export const WAITING_REFUSES_MESSAGES =
	"The agent is waiting for answers to its tool calls. Answer them first, then send your message."

export const sendFailure = (error: unknown): Error =>
	error instanceof ApiError && error.code === ERROR_CODES.sessionAwaitingAction
		? new Error(WAITING_REFUSES_MESSAGES)
		: error instanceof Error
			? error
			: new Error(errorMessage(error))

export const NOT_WAITING =
	"This call is no longer waiting: it was already answered, or the turn ended."

export const answerFailure = (error: unknown): Error =>
	error instanceof ApiError && error.status === 409
		? new Error(NOT_WAITING)
		: error instanceof Error
			? error
			: new Error(errorMessage(error))

export const MAX_RESULT_LENGTH = 16_384
