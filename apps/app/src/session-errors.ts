import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { MAX_DENY_MESSAGE_LENGTH } from "@checkfu/sdk/Limits"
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

export const lengthError = (value: string | null | undefined, limit: number): string | undefined =>
	(value?.length ?? 0) > limit
		? `Enter up to ${limit.toLocaleString("en-US")} UTF-16 code units.`
		: undefined

export const denialLengthError = (value: string): string | undefined =>
	lengthError(value.trim(), MAX_DENY_MESSAGE_LENGTH)

export const credentialErrorFor = (
	message: string | null | undefined,
	code: string | null | undefined,
	servers: ReadonlyArray<{ readonly name: string }>,
) => {
	const networkBlocked = code === ERROR_CODES.mcpServerBlocked
	if (
		message === null ||
		message === undefined ||
		(!networkBlocked &&
			code !== ERROR_CODES.mcpServerCredentialInvalid &&
			code !== ERROR_CODES.mcpServerCredentialsAmbiguous)
	) {
		return undefined
	}
	const server = /MCP server "([^"]+)"/u.exec(message)?.[1]
	return server === undefined || !servers.some(({ name }) => name === server)
		? undefined
		: {
				server,
				message: networkBlocked
					? message +
						" Allow its host in the environment's networking, or choose another environment."
					: message,
			}
}
