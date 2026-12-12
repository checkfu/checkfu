import * as Schema from "effect/Schema"
import { BEARER_SEND, credentialBinding } from "@checkfu/sdk/CredentialTarget"
import type { CredentialAuth } from "@checkfu/sdk/Schemas"
import {
	exchangeOAuthCode,
	OAuthClientRequired,
	prepareApiAuthorization,
	prepareOAuthAuthorization,
	startOAuthAuthorization,
} from "./OAuthAuthorization.ts"
import { makeOAuthAuthorizations } from "./OAuthAuthorizations.ts"
import type {
	ApiAuthorization,
	OAuthConnectionStartResult,
	OAuthOwnerResult,
} from "./OAuthCalls.ts"
import { liveGrant, makeOAuthGrantStore } from "./OAuthGrantStore.ts"
import type { CredentialAccess } from "../Api.ts"
import { makeSecretCustody } from "./SecretCustody.ts"
import type { CustodySql, SecretCustody } from "./SecretCustody.ts"
import type { CustodyEncryption } from "./CustodyCipher.ts"

export const makeOAuthOwner = (
	sql: CustodySql,
	custody: SecretCustody,
	grants: ReturnType<typeof makeOAuthGrantStore>,
	attempts: ReturnType<typeof makeOAuthAuthorizations>,
	options: {
		readonly fetch: typeof fetch
		readonly now: () => number
		readonly access: (credential: string) => Promise<CredentialAccess>
		readonly reserve: (write: () => boolean) => Promise<boolean>
		readonly changed: (credential: string) => void
		readonly retain: (promise: Promise<void>) => void
		readonly encryption?: CustodyEncryption
	},
) => {
	const flights = new Map<
		string,
		{
			readonly credential: string
			readonly abort: AbortController
			readonly promise: Promise<OAuthOwnerResult>
		}
	>()
	const stamp = (credential: string) =>
		JSON.stringify({ held: custody.read(credential), grant: grants.read(credential) })
	const abortExchanges = (credential?: string): void => {
		for (const flight of flights.values()) {
			if (credential === undefined || credential === flight.credential) {
				flight.abort.abort()
			}
		}
	}
	type Refusal = Extract<OAuthOwnerResult, { readonly type: "refused" }>
	const refused = (reason: Refusal["reason"]): Refusal => ({ type: "refused", reason })
	return {
		begin: async (request: {
			readonly attempt: string
			readonly credential: string
			readonly auth: CredentialAuth
			readonly nonce: string
			readonly state: string
			readonly browser: string
			readonly origin: string
			readonly scope: string
			readonly client?: { readonly id: string; readonly secret: string | null }
			readonly api?: ApiAuthorization
		}): Promise<OAuthConnectionStartResult> => {
			try {
				attempts.expire()
				const binding = credentialBinding(request.auth)
				const before = stamp(request.credential)
				const target = binding.targets[0]
				if (
					(request.api === undefined
						? binding.match !== "exact" ||
							binding.targets.length !== 1 ||
							binding.send.type !== "header" ||
							binding.send.name.toLowerCase() !== BEARER_SEND.name.toLowerCase() ||
							binding.send.value.toLowerCase() !== BEARER_SEND.value.toLowerCase()
						: binding.match !== "prefix") ||
					target === undefined ||
					custody.ended(request.credential) ||
					custody.locked(request.credential) ||
					grants.read(request.credential).type === "locked" ||
					(await options.access(request.credential)) === "ended"
				) {
					return refused("unavailable")
				}
				const client = request.client === undefined ? {} : { client: request.client }
				const prepared =
					request.api === undefined
						? await prepareOAuthAuthorization({
								server: target,
								origin: request.origin,
								scope: request.scope,
								fetch: options.fetch,
								...client,
							})
						: await prepareApiAuthorization({
								target,
								origin: request.origin,
								api: request.api,
								...client,
							})
				const redirect = prepared.redirect
				const start = await startOAuthAuthorization(
					prepared,
					request.state,
					redirect,
					request.api?.params,
				)
				if ((await options.access(request.credential)) === "ended") {
					return refused("unavailable")
				}
				const reserved = await options.reserve(() => {
					if (custody.ended(request.credential) || stamp(request.credential) !== before) {
						return false
					}
					// All writers here share this outer transaction. A failed reservation
					// must not leave an ordinary credential containing a pending marker.
					const transaction: CustodySql = { exec: sql.exec, transaction: (run) => run() }
					const secrets = makeSecretCustody(transaction, undefined, options.encryption)
					const marker = secrets.put(
						request.credential,
						{ auth: request.auth, token: crypto.randomUUID() },
						"create",
					)
					if (marker.refused !== null) {
						return false
					}
					const transactions = makeOAuthAuthorizations(
						transaction,
						makeOAuthGrantStore(transaction, secrets, options.encryption),
						options.now,
						options.encryption,
					)
					const admitted = transactions.begin(request.attempt, request.credential, prepared, {
						nonce: request.nonce,
						state: request.state,
						browser: request.browser,
						redirect,
						verifier: start.codeVerifier,
						admitted: () => true,
					})
					if (admitted === null) {
						throw new Error("The authorization reservation was refused.")
					}
					return true
				})
				if (!reserved) {
					return refused("changed")
				}
				if (liveGrant(grants.read(request.credential))) {
					abortExchanges(request.credential)
				} else {
					options.changed(request.credential)
				}
				return { type: "redirect", url: start.authorizationUrl.href }
			} catch (error) {
				// Provider and codec errors can contain credentials or authorization codes.
				// Only this fixed setup condition is distinguished at the owner boundary.
				return Schema.is(OAuthClientRequired)(error)
					? { type: "refused", reason: "client_required", redirect_uri: error.redirect }
					: refused("failed")
			}
		},
		stage: async (
			id: string,
			nonce: string,
			state: string,
			code: string,
			issuer: string | undefined,
			redirect: string,
		): Promise<boolean> => {
			try {
				attempts.expire()
				return await attempts.stage(id, nonce, state, code, issuer, redirect)
			} catch {
				return false
			}
		},
		deny: async (
			id: string,
			nonce: string,
			state: string,
			issuer: string | undefined,
			redirect: string,
		): Promise<boolean> => {
			try {
				attempts.expire()
				return await attempts.deny(id, nonce, state, issuer, redirect)
			} catch {
				return false
			}
		},
		confirm: async (id: string, nonce: string, browser: string): Promise<OAuthOwnerResult> => {
			try {
				attempts.expire()
				const claim = attempts.claim(id, nonce, browser)
				if (claim.type === "complete") {
					return (await options.access(claim.credential)) === "held" &&
						attempts.completed(id, nonce, browser, claim.credential)
						? { type: "connected" }
						: refused("unavailable")
				}
				if (claim.type === "claimed") {
					const active = flights.get(id)
					if (active !== undefined) {
						return await active.promise
					}
					attempts.fail(id)
					return refused("reconnect")
				}
				if (claim.type !== "exchange") {
					return refused("unavailable")
				}
				const abort = new AbortController()
				const promise: Promise<OAuthOwnerResult> = Promise.resolve().then(async () => {
					try {
						const tokens = await exchangeOAuthCode(claim.prepared, claim.request, {
							fetch: options.fetch,
							now: options.now,
							signal: abort.signal,
							mayDispatch: async () =>
								(await options.access(claim.credential)) === "held" &&
								attempts.mayDispatch(id, claim.credential, claim.epoch),
						})
						if ((await options.access(claim.credential)) !== "held") {
							attempts.fail(id)
							return refused("unavailable")
						}
						if (!attempts.complete(id, claim.credential, claim.epoch, tokens)) {
							attempts.fail(id)
							return refused("reconnect")
						}
						return { type: "connected" }
					} catch {
						attempts.fail(id)
						return refused("reconnect")
					} finally {
						flights.delete(id)
					}
				})
				flights.set(id, { credential: claim.credential, abort, promise })
				options.retain(
					promise.then(
						() => undefined,
						() => undefined,
					),
				)
				return await promise
			} catch {
				return refused("failed")
			}
		},
		changed: abortExchanges,
	}
}
