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

export const WORKSPACE_FULL =
	"The workspace already runs as many sessions as it may. Your session is saved: start it again when another one goes idle."

export const startFailureMessage = (error: unknown): string =>
	error instanceof ApiError && error.code === ERROR_CODES.workspaceConcurrencyLimited
		? WORKSPACE_FULL
		: errorMessage(error)

export const NOT_WAITING =
	"This call is no longer waiting: it was already answered, or the turn ended."

export const answerFailure = (error: unknown): Error =>
	error instanceof ApiError && error.status === 409
		? new Error(NOT_WAITING)
		: error instanceof Error
			? error
			: new Error(errorMessage(error))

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
