import type { CredentialResolution, CredentialResolver } from "./CredentialResolver.ts"
import {
	APPROVAL_AUTHORIZATION_CHANGED,
	credentialRefused as refusedWith,
	staticCredential,
} from "./CredentialResolver.ts"
import { CREDENTIAL_LOCKED_MESSAGE } from "./CustodyCipher.ts"
import { grantAuthorization, grantServes } from "./OAuthGrantStore.ts"
import type {
	makeOAuthGrantStore,
	OAuthFailure,
	OAuthProfile,
	StoredOAuthGrant,
} from "./OAuthGrantStore.ts"
import { isRefreshRefused, REFRESH_MARGIN_MS, refreshOAuthTokens } from "./OAuthHttp.ts"
import { classifyRefreshFailure } from "./OAuthRefreshOutcome.ts"
import type { OAuthFailureReason } from "./OAuthRefreshOutcome.ts"
import type { SecretCustody } from "./SecretCustody.ts"
import type { OAuthStatus } from "./OAuthCalls.ts"

export { REFRESH_MARGIN_MS }

const AUTHORIZE = "This connection needs authorization. Reconnect it from the dashboard."
const ROTATE =
	"This credential's OAuth tokens no longer work. Update the credential with new tokens through the API."
const CONNECT =
	"This credential's OAuth tokens no longer work. Sign in again from a connect link, or update the credential with new tokens through the API."

const reauthorize = (grant: StoredOAuthGrant | null): string =>
	grant?.profile?.connect_link === true
		? CONNECT
		: grant?.profile?.supplied === true
			? ROTATE
			: AUTHORIZE
const CHANGED = "The connection changed before the request could be sent. Try again."
const RETRY_REFRESH = "The connection could not be refreshed. Try again."
const REJECTED = "The server rejected a fresh token. Try again shortly."
const UNCHECKED = "The connection could not be checked. Try again."
const credentialRefused = (refused: string) =>
	refusedWith(refused, refused === AUTHORIZE || refused === ROTATE || refused === CONNECT)
export const REJECTION_REFRESH_INTERVAL_MS = 30_000

const waiting = <A>(promise: Promise<A>, signal?: AbortSignal): Promise<A> => {
	if (signal === undefined) {
		return promise
	}
	signal.throwIfAborted()
	return new Promise((resolve, reject) => {
		const aborted = () => reject(signal.reason)
		signal.addEventListener("abort", aborted, { once: true })
		void promise.then(
			(value) => {
				signal.removeEventListener("abort", aborted)
				resolve(value)
			},
			(error: unknown) => {
				signal.removeEventListener("abort", aborted)
				reject(error)
			},
		)
	})
}

export const makeOAuthCredentials = (
	custody: Pick<SecretCustody, "read" | "ended"> & {
		readonly locked?: (credentialId: string) => boolean
	},
	grants: ReturnType<typeof makeOAuthGrantStore>,
	options: {
		readonly fetch: typeof fetch
		readonly now: () => number
		readonly live: (credentialId: string) => Promise<boolean>
		readonly retain: (promise: Promise<void>) => void
		/** The secrets the workspace holds now for the client of this grant, last updated first. */
		readonly clientSecrets?: (
			credentialId: string,
			profile: OAuthProfile,
		) => Promise<ReadonlyArray<string>>
		readonly notify?: (
			credentialId: string,
			epoch: number,
			reason: OAuthFailureReason,
		) => Promise<boolean>
	},
) => {
	const flights = new Map<
		string,
		{
			readonly epoch: number
			readonly abort: AbortController
			readonly promise: Promise<string | null>
		}
	>()
	const announcing = new Set<string>()
	const announce = (credentialId: string): void => {
		const current = grants.read(credentialId)
		if (options.notify === undefined || current.type !== "held") {
			return
		}
		const { grant } = current
		const { phase, epoch } = grant.lifecycle
		const key = `${credentialId}:${epoch}`
		if (phase !== "reauthorize" || grant.notified_epoch === epoch || announcing.has(key)) {
			return
		}
		announcing.add(key)
		options.retain(
			options
				.notify(credentialId, epoch, grant.last_failure?.reason ?? "unrecognised")
				.then(
					(sent) => {
						if (sent) {
							grants.markNotified(credentialId, epoch)
						}
					},
					() => undefined,
				)
				.finally(() => announcing.delete(key)),
		)
	}
	const lose = (credentialId: string, epoch: number, failure: OAuthFailure): void => {
		if (grants.lose(credentialId, epoch, failure)) {
			announce(credentialId)
		}
	}
	const failed = (error: unknown) => {
		const refusal = isRefreshRefused(error) ? error : null
		return classifyRefreshFailure({
			status: refusal?.status ?? null,
			error: refusal?.error ?? null,
			retryAfter: refusal?.retryAfter ?? null,
			now: options.now(),
		})
	}
	const withCurrentSecret = async (
		credentialId: string,
		{ profile, ...grant }: StoredOAuthGrant,
	): Promise<StoredOAuthGrant | null> => {
		if (options.clientSecrets === undefined || profile === null || profile.client_secret === null) {
			return null
		}
		const held = await options.clientSecrets(credentialId, profile).catch(() => [])
		const current = held.find((secret) => secret !== profile.client_secret)
		return current === undefined
			? null
			: { ...grant, profile: { ...profile, client_secret: current } }
	}
	const ownsRefresh = (credentialId: string, epoch: number) => {
		const current = grants.read(credentialId)
		return (
			current.type === "held" &&
			current.grant.lifecycle.phase === "refreshing" &&
			current.grant.lifecycle.epoch === epoch
		)
	}
	const refresh = (
		credentialId: string,
		ready: StoredOAuthGrant,
	): Promise<string | null> | null => {
		const grant = grants.beginRefresh(credentialId, ready.lifecycle.epoch, options.now())
		if (grant === null) {
			return null
		}
		const epoch = grant.lifecycle.epoch
		const abort = new AbortController()
		const refused = reauthorize(grant)
		const promise = Promise.resolve().then(async () => {
			let unsent = false
			let dispatched = false
			let received = false
			try {
				const send = (from: StoredOAuthGrant) =>
					refreshOAuthTokens(from, {
						fetch: async (input, init) => {
							// The authority check awaited RPC. Recheck custody at the network boundary.
							if (!ownsRefresh(credentialId, epoch)) {
								unsent = true
								throw new Error(CHANGED)
							}
							init?.signal?.throwIfAborted()
							dispatched = true
							return options.fetch(input, init)
						},
						now: options.now,
						signal: abort.signal,
						mayDispatch: async () => {
							if (await options.live(credentialId)) {
								return true
							}
							unsent = true
							return false
						},
					})
				let sent = grant
				const tokens = await send(grant).catch(async (error: unknown) => {
					const { reason } = failed(error)
					// Services report a refused client under codes of their own, so an unknown code counts too.
					const renewed =
						reason === "client_rejected" || reason === "unrecognised"
							? await withCurrentSecret(credentialId, grant)
							: null
					if (renewed === null) {
						throw error
					}
					sent = renewed
					return send(renewed)
				})
				received = true
				// No answer is not a removal: the new tokens are kept, and each use checks again.
				const live = await options.live(credentialId).catch(() => null)
				if (live === false) {
					lose(credentialId, epoch, { reason: "credential_removed", at: options.now() })
					return refused
				}
				return grants.commitRefresh(credentialId, epoch, tokens, sent.profile) ? null : refused
			} catch (error) {
				const outcome = failed(error)
				if (
					!unsent &&
					!received &&
					!abort.signal.aborted &&
					outcome.kind === "retry" &&
					grants.deferRefresh(
						credentialId,
						epoch,
						dispatched ? options.now() + outcome.retryAfterMs : null,
						{ reason: outcome.reason, at: options.now() },
					)
				) {
					return RETRY_REFRESH
				}
				lose(credentialId, epoch, {
					reason: received
						? "refresh_unconfirmed"
						: unsent || abort.signal.aborted
							? "credential_removed"
							: outcome.reason,
					at: options.now(),
				})
				return refused
			} finally {
				if (flights.get(credentialId)?.epoch === epoch) {
					flights.delete(credentialId)
				}
			}
		})
		flights.set(credentialId, { epoch, abort, promise })
		// A caller cancelling its tool must not strand a rotating refresh token.
		options.retain(
			promise.then(
				() => undefined,
				() => undefined,
			),
		)
		return promise
	}
	const expired = (grant: StoredOAuthGrant): boolean =>
		grant.expires_at !== null && grant.expires_at <= options.now()
	const unusable = (grant: StoredOAuthGrant): boolean => grant.rejected === true || expired(grant)
	const dueByClock = (grant: StoredOAuthGrant): boolean =>
		expired(grant) ||
		(grant.refresh_token !== null &&
			grant.expires_at !== null &&
			(grant.refresh_at ?? grant.expires_at - REFRESH_MARGIN_MS) <= options.now())
	const waitingToRetry = (grant: StoredOAuthGrant): boolean =>
		(grant.refresh_retry_at ?? 0) > options.now()
	const due = (grant: StoredOAuthGrant, refreshed: boolean): boolean =>
		unusable(grant) || (!refreshed && !waitingToRetry(grant) && dueByClock(grant))
	const braked = (grant: StoredOAuthGrant): boolean =>
		grant.rejected === true &&
		!dueByClock(grant) &&
		(grant.rejection_refresh_at ?? Number.NEGATIVE_INFINITY) >
			options.now() - REJECTION_REFRESH_INTERVAL_MS
	const resolve: CredentialResolver = async (credentialId, url, signal, expectedAuthorization) => {
		try {
			let refreshed = false
			let resumed = false
			let fellBack = false
			for (;;) {
				signal?.throwIfAborted()
				const base = staticCredential(custody, credentialId, url)
				if ("refused" in base) {
					return base
				}
				const current = grants.read(credentialId)
				if (current.type === "locked") {
					return credentialRefused(CREDENTIAL_LOCKED_MESSAGE)
				}
				if (
					expectedAuthorization !== undefined &&
					grantAuthorization(current) !== expectedAuthorization
				) {
					return credentialRefused(APPROVAL_AUTHORIZATION_CHANGED)
				}
				const grant = current.type === "held" ? current.grant : null
				if (
					current.type === "missing" ||
					grant?.lifecycle.phase === "static" ||
					grant?.lifecycle.phase === "erased"
				) {
					const epoch = grant?.lifecycle.epoch
					const valid = () => {
						const next = grants.read(credentialId)
						return (
							base.valid() &&
							(epoch === undefined
								? next.type === "missing"
								: next.type === "held" &&
									next.grant.lifecycle.epoch === epoch &&
									(next.grant.lifecycle.phase === "static" ||
										next.grant.lifecycle.phase === "erased"))
						)
					}
					return (await options.live(credentialId)) && valid()
						? { held: base.held, valid }
						: credentialRefused(CHANGED)
				}
				if (
					grant === null ||
					grant.profile === null ||
					!grantServes(base.held.auth, grant.profile, url)
				) {
					return credentialRefused(reauthorize(grant))
				}
				const { epoch, phase } = grant.lifecycle
				if (phase !== "ready" && phase !== "refreshing") {
					announce(credentialId)
					return credentialRefused(reauthorize(grant))
				}
				if (phase === "ready" && !due(grant, refreshed)) {
					const token = grant.access_token
					if (token === null) {
						return credentialRefused(reauthorize(grant))
					}
					const heldAccess = () => {
						const next = grants.read(credentialId)
						return base.valid() &&
							next.type === "held" &&
							next.grant.lifecycle.phase === "ready" &&
							next.grant.lifecycle.epoch === epoch &&
							next.grant.access_token === token
							? next.grant
							: null
					}
					const valid = () => {
						const current = heldAccess()
						return current !== null && !unusable(current)
					}
					if (!(await options.live(credentialId))) {
						return credentialRefused(CHANGED)
					}
					const checked = heldAccess()
					if (checked === null) {
						return credentialRefused(CHANGED)
					}
					if (!unusable(checked)) {
						return {
							held: { auth: base.held.auth, token },
							valid,
							rejected: () => {
								grants.rejectAccess(credentialId, epoch, token)
							},
						} satisfies CredentialResolution
					}
					// The token expired during the live check, before any tool request was sent.
					if (refreshed) {
						return credentialRefused(CHANGED)
					}
				}
				if (refreshed) {
					return credentialRefused(reauthorize(grant))
				}
				if (phase === "ready" && waitingToRetry(grant)) {
					return credentialRefused(RETRY_REFRESH)
				}
				if (phase === "ready" && braked(grant)) {
					return credentialRefused(REJECTED)
				}
				const inFlight = flights.get(credentialId)
				if (phase === "refreshing" && inFlight?.epoch !== epoch) {
					if (resumed || !grants.resumeRefresh(credentialId, epoch)) {
						return credentialRefused(CHANGED)
					}
					resumed = true
					continue
				}
				const promise = inFlight?.epoch === epoch ? inFlight.promise : refresh(credentialId, grant)
				if (promise === null) {
					lose(credentialId, epoch, { reason: "no_refresh_token", at: options.now() })
					return credentialRefused(reauthorize(grant))
				}
				const refused = await waiting(promise, signal)
				if (refused === RETRY_REFRESH && !fellBack && !unusable(grant)) {
					fellBack = true
					continue
				}
				if (refused !== null) {
					return credentialRefused(refused)
				}
				refreshed = true
			}
		} catch {
			return credentialRefused(UNCHECKED)
		}
	}
	const status = (credentialId: string): OAuthStatus => {
		const current = grants.read(credentialId)
		const empty = { expires_at: null, issuer: null, server_url: null }
		if (current.type === "unavailable" || current.type === "locked") {
			return { ...empty, state: "unavailable" }
		}
		if (current.type === "invalid") {
			return { ...empty, state: "reconnect" }
		}
		if (current.type === "missing") {
			return { ...empty, state: "static" }
		}
		const { grant } = current
		const { phase, epoch } = grant.lifecycle
		if (phase === "static" || phase === "erased") {
			return { ...empty, state: "static" }
		}
		if (
			phase === "refreshing" &&
			flights.get(credentialId)?.epoch !== epoch &&
			grants.resumeRefresh(credentialId, epoch)
		) {
			return status(credentialId)
		}
		if (phase === "ready" && grant.refresh_token === null && unusable(grant)) {
			lose(credentialId, epoch, { reason: "no_refresh_token", at: options.now() })
			return { ...empty, state: "reconnect", reason: "no_refresh_token" }
		}
		announce(credentialId)
		return {
			state: phase === "ready" ? "connected" : phase === "reauthorize" ? "reconnect" : phase,
			expires_at: grant.expires_at,
			issuer: grant.profile?.issuer ?? null,
			server_url: grant.profile?.server_url ?? null,
			...(grant.last_failure === undefined ? {} : { reason: grant.last_failure.reason }),
		}
	}
	return {
		resolve,
		authorization: grants.authorization,
		status,
		changed: (credentialId?: string): void => {
			for (const [id, flight] of flights) {
				if (credentialId === undefined || credentialId === id) {
					flight.abort.abort()
				}
			}
		},
	}
}
