import { isAllowedHost } from "@checkfu/authoring/environment-setup"

/** Hosts a machine may reach, or null for any public host. */
export type Allowlist = ReadonlyArray<string> | null

/**
 * The operator's own list from `--allowed-hosts`: none given lets each environment's networking
 * decide, a comma-separated list narrows every session to it, and an empty one blocks all egress.
 */
export const operatorAllowlist = (flag: string | undefined): Allowlist =>
	flag === undefined
		? null
		: flag
				.split(",")
				.map((host) => host.trim())
				.filter((host) => host !== "")

/** What the runner's start line says it lets machines reach. */
export const describeEgress = (operator: Allowlist): string =>
	operator === null
		? "egress: public hosts, narrowed by each environment's networking"
		: operator.length === 0
			? "egress: none (--allowed-hosts is empty)"
			: `egress: only ${operator.join(", ")}, narrowed by each environment's networking`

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
