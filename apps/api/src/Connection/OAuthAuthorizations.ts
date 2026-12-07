import { OAuthEpoch } from "@checkfu/domain/Vault/OAuthLifecycle"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { defaultCustodyEncryption, rewrapCustodyValue } from "./CustodyCipher.ts"
import type {
	CustodyEncryption,
	CustodyRewrapDirection,
	CustodyRewrapResult,
} from "./CustodyCipher.ts"
import type { PreparedOAuthAuthorization } from "./OAuthAuthorization.ts"
import { liveGrant, OAuthProfile } from "./OAuthGrantStore.ts"
import type { makeOAuthGrantStore, OAuthTokenPair } from "./OAuthGrantStore.ts"
import type { CustodySql } from "./SecretCustody.ts"

const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(65_536))
export const OAuthAuthorizationAttempt = Schema.Struct({
	version: Schema.Literal(1),
	credential: Text,
	epoch: OAuthEpoch,
	nonce: Text,
	state: Text,
	browser: Text,
	redirect: Text,
	expires: Schema.Int,
	scope: Schema.String.check(Schema.isMaxLength(8192)),
	iss_supported: Schema.Boolean,
	verifier: Schema.NullOr(Text),
	code: Schema.NullOr(Text),
	issuer: Schema.NullOr(Text),
	phase: Schema.Literals(["pending", "received", "claimed", "complete", "failed"]),
	reconnect: Schema.optionalKey(OAuthProfile),
})
type Attempt = typeof OAuthAuthorizationAttempt.Type
const json = Schema.fromJsonString(OAuthAuthorizationAttempt)
const decodeRawRow = Schema.decodeUnknownOption(Schema.Struct({ record: Schema.String }))
const decodeRawIdRow = Schema.decodeUnknownOption(
	Schema.Struct({ id: Schema.String, record: Schema.String }),
)
const decodeAttempt = Schema.decodeUnknownOption(json)
const encode = Schema.encodeOption(json)
export const OAUTH_AUTHORIZATIONS_TABLE =
	"CREATE TABLE IF NOT EXISTS oauth_authorizations_v1 (id TEXT PRIMARY KEY, credential_id TEXT NOT NULL, expires INTEGER NOT NULL, record TEXT NOT NULL)"

export const makeOAuthAuthorizations = (
	sql: CustodySql,
	grants: ReturnType<typeof makeOAuthGrantStore>,
	now: () => number,
	encryption: CustodyEncryption = defaultCustodyEncryption,
) => {
	sql.exec(OAUTH_AUTHORIZATIONS_TABLE)
	const { cipher, scope } = encryption
	const aad = (id: string) => `oauth_attempt:${scope}:${id}`
	const read = (id: string): Attempt | null => {
		for (const row of sql.exec("SELECT record FROM oauth_authorizations_v1 WHERE id = ?", id)) {
			const raw = Option.getOrNull(decodeRawRow(row))
			if (raw === null) {
				return null
			}
			const opened = cipher.open(raw.record, aad(id))
			if (!opened.ok) {
				return null
			}
			return Option.getOrNull(decodeAttempt(opened.value))
		}
		return null
	}
	const write = (id: string, attempt: Attempt) => {
		const encoded = encode(attempt)
		if (Option.isNone(encoded)) {
			throw new Error("The private authorization attempt could not be stored.")
		}
		sql.exec(
			"INSERT INTO oauth_authorizations_v1 (id, credential_id, expires, record) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET record = excluded.record",
			id,
			attempt.credential,
			attempt.expires,
			cipher.seal(encoded.value, aad(id)),
		)
	}
	const pending = (attempt: Attempt) => {
		const current = grants.read(attempt.credential)
		if (attempt.reconnect !== undefined) {
			return current.type === "held" &&
				(liveGrant(current) || current.grant.lifecycle.phase === "reauthorize")
				? attempt.reconnect
				: null
		}
		return current.type === "held" &&
			current.grant.lifecycle.phase === "authorizing" &&
			current.grant.lifecycle.epoch === attempt.epoch &&
			current.grant.profile !== null
			? current.grant.profile
			: null
	}
	const belongs = (attempt: Attempt | null, nonce: string, browser?: string): attempt is Attempt =>
		attempt !== null &&
		attempt.expires > now() &&
		attempt.nonce === nonce &&
		(browser === undefined || attempt.browser === browser)
	const failed = (id: string, attempt: Attempt) => {
		write(id, { ...attempt, code: null, verifier: null, issuer: null, phase: "failed" })
		if (attempt.reconnect === undefined) {
			grants.lose(attempt.credential, attempt.epoch, { reason: "attempt_failed", at: now() })
		}
	}
	return {
		nextExpiry: (): number | null => {
			const decoder = Schema.decodeUnknownOption(
				Schema.Struct({ expires: Schema.NullOr(Schema.Int) }),
			)
			for (const row of sql.exec("SELECT MIN(expires) AS expires FROM oauth_authorizations_v1")) {
				return Option.getOrNull(decoder(row))?.expires ?? null
			}
			return null
		},
		begin: (
			id: string,
			credential: string,
			prepared: PreparedOAuthAuthorization,
			options: {
				readonly nonce: string
				readonly state: string
				readonly browser: string
				readonly redirect: string
				readonly verifier: string
				readonly admitted: () => boolean
			},
		): number | null => {
			const reconnect = liveGrant(grants.read(credential))
			const hooks = {
				admitted: options.admitted,
				committed: (epoch: number) => {
					if (
						Array.from(sql.exec("SELECT id FROM oauth_authorizations_v1 WHERE id = ?", id))
							.length !== 0
					) {
						throw new Error("The authorization attempt already exists.")
					}
					sql.exec("DELETE FROM oauth_authorizations_v1 WHERE credential_id = ?", credential)
					if (
						Array.from(sql.exec("SELECT id FROM oauth_authorizations_v1 LIMIT 32")).length >= 32
					) {
						throw new Error("Too many authorizations are pending. Try again later.")
					}
					write(id, {
						version: 1,
						credential,
						epoch,
						nonce: options.nonce,
						state: options.state,
						browser: options.browser,
						redirect: options.redirect,
						expires: now() + 300_000,
						scope: prepared.scope,
						iss_supported: prepared.issParameterSupported,
						verifier: options.verifier,
						code: null,
						issuer: null,
						phase: "pending",
						...(reconnect ? { reconnect: prepared.profile } : {}),
					})
				},
			}
			return reconnect
				? grants.stageAuthorization(credential, prepared.profile, hooks)
				: grants.beginAuthorization(credential, prepared.profile, hooks)
		},
		stage: async (
			id: string,
			nonce: string,
			state: string,
			code: string,
			issuer: string | undefined,
			redirect: string,
		): Promise<boolean> => {
			const { validateAuthorizationResponseIssuer } = await import("@modelcontextprotocol/client")
			return sql.transaction(() => {
				const attempt = read(id)
				if (
					!belongs(attempt, nonce) ||
					attempt.state !== state ||
					attempt.phase !== "pending" ||
					attempt.redirect !== redirect
				) {
					return false
				}
				const profile = pending(attempt)
				if (profile === null) {
					return false
				}
				try {
					validateAuthorizationResponseIssuer({
						iss: issuer,
						expectedIssuer: profile.issuer,
						issParameterSupported: attempt.iss_supported,
					})
				} catch {
					return false
				}
				write(id, { ...attempt, phase: "received", code, issuer: issuer ?? null })
				return true
			})
		},
		deny: async (
			id: string,
			nonce: string,
			state: string,
			issuer: string | undefined,
			redirect: string,
		): Promise<boolean> => {
			const { validateAuthorizationResponseIssuer } = await import("@modelcontextprotocol/client")
			const attempt = read(id)
			if (
				!belongs(attempt, nonce) ||
				attempt.state !== state ||
				attempt.phase !== "pending" ||
				attempt.redirect !== redirect
			) {
				return false
			}
			const profile = pending(attempt)
			if (profile === null) {
				return false
			}
			try {
				validateAuthorizationResponseIssuer({
					iss: issuer,
					expectedIssuer: profile.issuer,
					issParameterSupported: attempt.iss_supported,
				})
			} catch {
				return false
			}
			failed(id, attempt)
			return true
		},
		claim: (id: string, nonce: string, browser: string) =>
			sql.transaction(() => {
				const attempt = read(id)
				if (!belongs(attempt, nonce, browser)) {
					return { type: "unavailable" as const }
				}
				if (attempt.phase === "complete") {
					return { type: "complete" as const, credential: attempt.credential }
				}
				const profile = pending(attempt)
				if (profile === null) {
					return { type: "unavailable" as const }
				}
				if (attempt.phase === "claimed") {
					return { type: "claimed" as const }
				}
				if (attempt.phase !== "received" || attempt.code === null || attempt.verifier === null) {
					return { type: "unavailable" as const }
				}
				write(id, { ...attempt, phase: "claimed", code: null, verifier: null, issuer: null })
				return {
					type: "exchange" as const,
					credential: attempt.credential,
					epoch: attempt.epoch,
					prepared: {
						profile,
						scope: attempt.scope,
						issParameterSupported: attempt.iss_supported,
						redirect: attempt.redirect,
					},
					request: {
						code: attempt.code,
						verifier: attempt.verifier,
						issuer: attempt.issuer ?? undefined,
						redirect: attempt.redirect,
					},
				}
			}),
		completed: (id: string, nonce: string, browser: string, credential: string): boolean => {
			const attempt = read(id)
			return (
				belongs(attempt, nonce, browser) &&
				attempt.phase === "complete" &&
				attempt.credential === credential
			)
		},
		mayDispatch: (id: string, credential: string, epoch: number): boolean => {
			const attempt = read(id)
			return (
				attempt !== null &&
				attempt.credential === credential &&
				attempt.epoch === epoch &&
				attempt.phase === "claimed" &&
				attempt.expires > now() &&
				pending(attempt) !== null
			)
		},
		complete: (id: string, credential: string, epoch: number, tokens: OAuthTokenPair): boolean => {
			const hooks = {
				admitted: () => {
					const attempt = read(id)
					return (
						attempt !== null &&
						attempt.credential === credential &&
						attempt.epoch === epoch &&
						attempt.phase === "claimed" &&
						attempt.expires > now()
					)
				},
				committed: () => {
					const attempt = read(id)
					if (attempt === null) {
						throw new Error("The authorization attempt is unavailable.")
					}
					write(id, { ...attempt, phase: "complete", code: null, verifier: null, issuer: null })
				},
			}
			const reconnect = read(id)?.reconnect
			return reconnect === undefined
				? grants.commitAuthorization(credential, epoch, tokens, hooks)
				: grants.commitStagedAuthorization(credential, reconnect, tokens, hooks)
		},
		fail: (id: string): void => {
			const attempt = read(id)
			if (attempt !== null && attempt.phase !== "complete") {
				failed(id, attempt)
			}
		},
		expire: (): void => {
			const ids = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }))
			for (const row of sql.exec(
				"SELECT id FROM oauth_authorizations_v1 WHERE expires <= ?",
				now(),
			)) {
				const decoded = ids(row)
				if (Option.isNone(decoded)) {
					continue
				}
				const attempt = read(decoded.value.id)
				if (attempt !== null && attempt.phase !== "complete") {
					failed(decoded.value.id, attempt)
				}
			}
			sql.exec("DELETE FROM oauth_authorizations_v1 WHERE expires <= ?", now())
		},
		// The caller invokes these inside the base credential's existing transaction.
		erased: (credential: string): void => {
			sql.exec("DELETE FROM oauth_authorizations_v1 WHERE credential_id = ?", credential)
		},
		sealed: (): void => {
			sql.exec("DELETE FROM oauth_authorizations_v1")
		},
		rewrap: (direction: CustodyRewrapDirection): CustodyRewrapResult =>
			sql.transaction(() => {
				let updated = 0
				let skipped = 0
				let lockedCount = 0
				for (const row of sql.exec("SELECT id, record FROM oauth_authorizations_v1")) {
					const parsed = Option.getOrNull(decodeRawIdRow(row))
					if (parsed === null) {
						continue
					}
					const next = rewrapCustodyValue(cipher, parsed.record, aad(parsed.id), direction)
					if (next.status === "updated") {
						sql.exec(
							"UPDATE oauth_authorizations_v1 SET record = ? WHERE id = ?",
							next.value,
							parsed.id,
						)
						updated += 1
					} else if (next.status === "locked") {
						lockedCount += 1
					} else {
						skipped += 1
					}
				}
				return { updated, skipped, locked: lockedCount }
			}),
	}
}
