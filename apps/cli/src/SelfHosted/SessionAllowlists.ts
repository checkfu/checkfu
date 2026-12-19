import { isAllowedHost } from "@checkfu/authoring/environment-setup"

/** Hosts a machine may reach, or null for any public host. */
export type Allowlist = ReadonlyArray<string> | null

/** The hosts both lists allow; null allows any public host. */
export const stricterAllowlist = (operator: Allowlist, environment: Allowlist): Allowlist =>
	environment === null
		? operator
		: operator === null
			? environment
			: environment.filter((host) => isAllowedHost(operator, host))

/**
 * Each session's allowlist as its environment last sent it, held to the operator's own. A
 * session the runner has not been sent an allowlist for keeps the operator's.
 */
export const sessionAllowlists = (operator: Allowlist) => {
	const sessions = new Map<string, Allowlist>()
	return {
		set: (sessionId: string, environment: Allowlist) => void sessions.set(sessionId, environment),
		forget: (sessionId: string) => void sessions.delete(sessionId),
		of: (sessionId: string | null): Allowlist => {
			const environment = sessionId === null ? undefined : sessions.get(sessionId)
			return environment === undefined ? operator : stricterAllowlist(operator, environment)
		},
	}
}

export type SessionAllowlists = ReturnType<typeof sessionAllowlists>
