import {
	OAuthLifecycle,
	initialOAuthGrant,
	oauthAuthorizationCommitted,
	oauthAuthorizationStarted,
	oauthGrantErased,
	oauthGrantLost,
	oauthGrantReplaced,
	oauthReconnected,
	oauthRefreshCommitted,
	oauthRefreshStarted,
} from "@checkfu/domain/Vault"
import { BEARER_SEND, credentialBinding, matchesBinding } from "@checkfu/sdk/CredentialTarget"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import {
	CREDENTIAL_LOCKED_MESSAGE,
	defaultCustodyEncryption,
	rewrapCustodyValue,
} from "./CustodyCipher.ts"
import type {
	CustodyEncryption,
	CustodyRewrapDirection,
	CustodyRewrapResult,
} from "./CustodyCipher.ts"
import type { CustodySql, SecretCustody } from "./SecretCustody.ts"
import { OAuthFailureReason } from "./OAuthRefreshOutcome.ts"

export type OAuthFailure = { readonly reason: OAuthFailureReason; readonly at: number }

const PrivateText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(65_536))

export const OAuthProfile = Schema.Struct({
	server_url: PrivateText,
	issuer: PrivateText,
	resource: Schema.NullOr(PrivateText),
	authorization_endpoint: PrivateText,
	token_endpoint: PrivateText,
	client_id: PrivateText,
	client_secret: Schema.NullOr(PrivateText),
	client_auth: Schema.Literals(["none", "client_secret_basic", "client_secret_post"]),
	supplied: Schema.optionalKey(Schema.Literal(true)),
	scope_separator: Schema.optionalKey(Schema.Literal(",")),
	refresh_redirect_uri: Schema.optionalKey(PrivateText),
})
export type OAuthProfile = typeof OAuthProfile.Type

export const OAuthTokenPair = Schema.Struct({
	access_token: PrivateText,
	refresh_token: Schema.NullOr(PrivateText),
	expires_at: Schema.NullOr(Schema.Int),
	refresh_at: Schema.optionalKey(Schema.NullOr(Schema.Int)),
	scope: Schema.String.check(Schema.isMaxLength(8192)),
})
export type OAuthTokenPair = typeof OAuthTokenPair.Type

export const StoredOAuthGrant = Schema.Struct({
	version: Schema.Literal(1),
	lifecycle: OAuthLifecycle,
	authorization: Schema.NullOr(Schema.String).pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(null)),
	),
	profile: Schema.NullOr(OAuthProfile),
	access_token: Schema.NullOr(PrivateText),
	refresh_token: Schema.NullOr(PrivateText),
	expires_at: Schema.NullOr(Schema.Int),
	refresh_at: Schema.optionalKey(Schema.NullOr(Schema.Int)),
	refresh_retry_at: Schema.optionalKey(Schema.Int),
	rejected: Schema.optionalKey(Schema.Literal(true)),
	rejection_refresh_at: Schema.optionalKey(Schema.Int),
	notified_epoch: Schema.optionalKey(Schema.Int),
	last_failure: Schema.optionalKey(
		Schema.Struct({ reason: OAuthFailureReason, at: Schema.Int, ended: Schema.Boolean }),
	),
	scope: Schema.String.check(Schema.isMaxLength(8192)),
})
export type StoredOAuthGrant = typeof StoredOAuthGrant.Type

const GrantJson = Schema.fromJsonString(StoredOAuthGrant)
export const OAUTH_GRANTS_TABLE =
	"CREATE TABLE IF NOT EXISTS oauth_grants (credential_id TEXT PRIMARY KEY, grant TEXT NOT NULL)"
const decodeRawRow = Schema.decodeUnknownOption(Schema.Struct({ grant: Schema.String }))
const decodeRawIdRow = Schema.decodeUnknownOption(
	Schema.Struct({ credential_id: Schema.String, grant: Schema.String }),
)
const decodeGrant = Schema.decodeUnknownOption(GrantJson)
const encode = Schema.encodeOption(GrantJson)
const cleared = (lifecycle: OAuthLifecycle): StoredOAuthGrant => ({
	version: 1,
	lifecycle,
	authorization: null,
	profile: null,
	access_token: null,
	refresh_token: null,
	expires_at: null,
	scope: "",
})

const withTokens =
	(tokens: OAuthTokenPair) =>
	({ refresh_retry_at, rejected, last_failure, ...grant }: StoredOAuthGrant): StoredOAuthGrant => ({
		...grant,
		access_token: tokens.access_token,
		refresh_token: tokens.refresh_token,
		expires_at: tokens.expires_at,
		refresh_at: tokens.refresh_at ?? null,
		scope: tokens.scope,
	})

export const grantServes = (
	auth: Parameters<typeof credentialBinding>[0],
	profile: OAuthProfile,
	url?: string,
): boolean => {
	const binding = credentialBinding(auth)
	if (binding.match === "prefix") {
		return binding.targets.includes(profile.server_url)
	}
	return (
		binding.targets.length === 1 &&
		binding.send.type === "header" &&
		binding.send.name.toLowerCase() === BEARER_SEND.name.toLowerCase() &&
		binding.send.value.toLowerCase() === BEARER_SEND.value.toLowerCase() &&
		matchesBinding(binding, profile.server_url) &&
		(url === undefined || new URL(url).href === profile.server_url)
	)
}

const bindsTo = (
	held: { readonly auth: Parameters<typeof credentialBinding>[0] },
	profile: OAuthProfile,
): boolean => grantServes(held.auth, profile)

export const liveGrant = (read: ReadGrant | { readonly type: "unavailable" }): boolean =>
	read.type === "held" &&
	(read.grant.lifecycle.phase === "ready" || read.grant.lifecycle.phase === "refreshing")

type ReadGrant =
	| { readonly type: "missing" }
	| { readonly type: "invalid" }
	| { readonly type: "locked" }
	| { readonly type: "held"; readonly grant: StoredOAuthGrant }

const permitsAuthorization = ({ phase }: OAuthLifecycle) =>
	phase === "static" || phase === "erased" || phase === "ready" || phase === "refreshing"

export const grantAuthorization = (read: ReadGrant | { readonly type: "unavailable" }) =>
	read.type === "held" && permitsAuthorization(read.grant.lifecycle)
		? read.grant.authorization
		: null

export const makeOAuthGrantStore = (
	sql: CustodySql,
	secrets: Pick<SecretCustody, "read" | "ended"> & {
		readonly locked?: (credentialId: string) => boolean
	},
	encryption: CustodyEncryption = defaultCustodyEncryption,
) => {
	sql.exec(OAUTH_GRANTS_TABLE)
	const { cipher, scope } = encryption
	const aad = (credentialId: string) => `oauth_grant:${scope}:${credentialId}`
	const read = (credentialId: string): ReadGrant => {
		for (const row of sql.exec(
			"SELECT grant FROM oauth_grants WHERE credential_id = ?",
			credentialId,
		)) {
			const raw = decodeRawRow(row)
			if (Option.isNone(raw)) {
				return { type: "invalid" }
			}
			const opened = cipher.open(raw.value.grant, aad(credentialId))
			if (!opened.ok) {
				return { type: "locked" }
			}
			const decoded = decodeGrant(opened.value)
			if (Option.isNone(decoded)) {
				return { type: "invalid" }
			}
			const grant = decoded.value
			if (
				(grant.lifecycle.phase === "ready" || grant.lifecycle.phase === "refreshing") &&
				(grant.profile === null || grant.access_token === null)
			) {
				return { type: "invalid" }
			}
			return { type: "held", grant }
		}
		return { type: "missing" }
	}
	const write = (credentialId: string, grant: StoredOAuthGrant) => {
		const encoded = encode(grant)
		if (Option.isNone(encoded)) {
			throw new Error("The private authorization grant could not be stored.")
		}
		sql.exec(
			"INSERT INTO oauth_grants (credential_id, grant) VALUES (?, ?) ON CONFLICT (credential_id) DO UPDATE SET grant = excluded.grant",
			credentialId,
			cipher.seal(encoded.value, aad(credentialId)),
		)
	}
	const active = (credentialId: string) =>
		!secrets.ended(credentialId) && secrets.read(credentialId) !== null
	const commit = (
		credentialId: string,
		epoch: number,
		change: (grant: StoredOAuthGrant) => StoredOAuthGrant,
		transition: (state: OAuthLifecycle, epoch: number) => OAuthLifecycle,
		hooks?: { readonly admitted?: () => boolean; readonly committed?: () => void },
	): boolean =>
		sql.transaction(() => {
			const current = read(credentialId)
			if (
				!active(credentialId) ||
				current.type !== "held" ||
				current.grant.profile === null ||
				hooks?.admitted?.() === false
			) {
				return false
			}
			const { grant } = current
			const next = transition(grant.lifecycle, epoch)
			if (next === grant.lifecycle) {
				return false
			}
			write(credentialId, { ...change(grant), lifecycle: next })
			hooks?.committed?.()
			return true
		})
	return {
		read: (credentialId: string) =>
			secrets.ended(credentialId)
				? ({ type: "unavailable" } as const)
				: secrets.locked?.(credentialId) === true
					? ({ type: "locked" } as const)
					: active(credentialId)
						? read(credentialId)
						: ({ type: "unavailable" } as const),
		authorization: (credentialId: string): string | null =>
			sql.transaction(() => {
				if (!active(credentialId)) {
					return null
				}
				const current = read(credentialId)
				if (current.type === "invalid" || current.type === "locked") {
					return null
				}
				const grant = current.type === "missing" ? cleared(initialOAuthGrant) : current.grant
				if (!permitsAuthorization(grant.lifecycle)) {
					return null
				}
				if (grant.authorization !== null) {
					return grant.authorization
				}
				const authorization = crypto.randomUUID()
				write(credentialId, { ...grant, authorization })
				return authorization
			}),
		beginAuthorization: (
			credentialId: string,
			profile: OAuthProfile,
			hooks?: { readonly admitted?: () => boolean; readonly committed?: (epoch: number) => void },
		): number | null =>
			sql.transaction(() => {
				const current = read(credentialId)
				const held = secrets.read(credentialId)
				if (
					secrets.ended(credentialId) ||
					held === null ||
					current.type === "invalid" ||
					current.type === "locked" ||
					hooks?.admitted?.() === false
				) {
					return null
				}
				if (!bindsTo(held, profile)) {
					return null
				}
				const previous = current.type === "missing" ? initialOAuthGrant : current.grant.lifecycle
				const next = oauthAuthorizationStarted(previous)
				if (next === previous) {
					return null
				}
				write(credentialId, { ...cleared(next), authorization: crypto.randomUUID(), profile })
				hooks?.committed?.(next.epoch)
				return next.epoch
			}),
		stageAuthorization: (
			credentialId: string,
			profile: OAuthProfile,
			hooks: { readonly admitted: () => boolean; readonly committed: (epoch: number) => void },
		): number | null =>
			sql.transaction(() => {
				const current = read(credentialId)
				const held = secrets.read(credentialId)
				if (
					secrets.ended(credentialId) ||
					held === null ||
					!liveGrant(current) ||
					current.type !== "held" ||
					!bindsTo(held, profile) ||
					!hooks.admitted()
				) {
					return null
				}
				hooks.committed(current.grant.lifecycle.epoch)
				return current.grant.lifecycle.epoch
			}),
		commitStagedAuthorization: (
			credentialId: string,
			profile: OAuthProfile,
			tokens: OAuthTokenPair,
			hooks: { readonly admitted: () => boolean; readonly committed: () => void },
		): boolean =>
			sql.transaction(() => {
				const current = read(credentialId)
				if (!active(credentialId) || current.type !== "held" || !hooks.admitted()) {
					return false
				}
				const { grant } = current
				const next = oauthReconnected(grant.lifecycle)
				if (next === grant.lifecycle) {
					return false
				}
				write(credentialId, {
					...withTokens(tokens)(grant),
					lifecycle: next,
					profile,
					authorization: crypto.randomUUID(),
				})
				hooks.committed()
				return true
			}),
		commitAuthorization: (
			credentialId: string,
			epoch: number,
			tokens: OAuthTokenPair,
			hooks?: { readonly admitted?: () => boolean; readonly committed?: () => void },
		) => commit(credentialId, epoch, withTokens(tokens), oauthAuthorizationCommitted, hooks),
		beginRefresh: (credentialId: string, epoch: number, now: number): StoredOAuthGrant | null =>
			sql.transaction(() => {
				const current = read(credentialId)
				if (
					!active(credentialId) ||
					current.type !== "held" ||
					current.grant.refresh_token === null
				) {
					return null
				}
				const next = oauthRefreshStarted(current.grant.lifecycle, epoch)
				if (next === current.grant.lifecycle) {
					return null
				}
				const grant = {
					...current.grant,
					lifecycle: next,
					...(current.grant.rejected === true ? { rejection_refresh_at: now } : {}),
				}
				write(credentialId, grant)
				return grant
			}),
		commitRefresh: (credentialId: string, epoch: number, tokens: OAuthTokenPair) =>
			commit(credentialId, epoch, withTokens(tokens), oauthRefreshCommitted),
		resumeRefresh: (credentialId: string, epoch: number) =>
			commit(credentialId, epoch, (grant) => grant, oauthRefreshCommitted),
		deferRefresh: (
			credentialId: string,
			epoch: number,
			retryAt: number | null,
			failure: OAuthFailure,
		) =>
			commit(
				credentialId,
				epoch,
				(grant) => ({
					...grant,
					...(retryAt === null ? {} : { refresh_retry_at: retryAt }),
					last_failure: { ...failure, ended: false },
				}),
				oauthRefreshCommitted,
			),
		rejectAccess: (credentialId: string, epoch: number, token: string): boolean =>
			sql.transaction(() => {
				const current = read(credentialId)
				if (
					!active(credentialId) ||
					current.type !== "held" ||
					current.grant.lifecycle.phase !== "ready" ||
					current.grant.lifecycle.epoch !== epoch ||
					current.grant.access_token !== token
				) {
					return false
				}
				write(credentialId, { ...current.grant, rejected: true })
				return true
			}),
		markNotified: (credentialId: string, epoch: number): boolean =>
			sql.transaction(() => {
				const current = read(credentialId)
				if (
					current.type !== "held" ||
					current.grant.lifecycle.phase !== "reauthorize" ||
					current.grant.lifecycle.epoch !== epoch
				) {
					return false
				}
				write(credentialId, { ...current.grant, notified_epoch: epoch })
				return true
			}),
		lose: (credentialId: string, epoch: number, failure: OAuthFailure): boolean =>
			sql.transaction(() => {
				const current = read(credentialId)
				if (current.type !== "held") {
					return false
				}
				const next = oauthGrantLost(current.grant.lifecycle, epoch)
				if (next === current.grant.lifecycle) {
					return false
				}
				const { profile } = current.grant
				write(credentialId, {
					...cleared(next),
					profile: profile?.supplied === true ? profile : null,
					last_failure: { ...failure, ended: true },
				})
				return true
			}),
		// These hooks participate in the secret writer's existing SQL transaction.
		replaced: (credentialId: string): void => {
			const current = read(credentialId)
			if (current.type === "locked") {
				throw new Error(CREDENTIAL_LOCKED_MESSAGE)
			}
			const lifecycle =
				current.type === "invalid"
					? { phase: "erased" as const, epoch: Number.MAX_SAFE_INTEGER }
					: oauthGrantReplaced(
							current.type === "missing" ? initialOAuthGrant : current.grant.lifecycle,
						)
			write(credentialId, { ...cleared(lifecycle), authorization: crypto.randomUUID() })
		},
		erased: (credentialId: string): void => {
			const current = read(credentialId)
			if (current.type !== "missing") {
				write(
					credentialId,
					cleared(
						current.type === "invalid" || current.type === "locked"
							? { phase: "erased", epoch: Number.MAX_SAFE_INTEGER }
							: oauthGrantErased(current.grant.lifecycle),
					),
				)
			}
		},
		sealed: (): void => {
			sql.exec("DELETE FROM oauth_grants")
		},
		rewrap: (direction: CustodyRewrapDirection): CustodyRewrapResult =>
			sql.transaction(() => {
				let updated = 0
				let skipped = 0
				let lockedCount = 0
				for (const row of sql.exec("SELECT credential_id, grant FROM oauth_grants")) {
					const parsed = Option.getOrNull(decodeRawIdRow(row))
					if (parsed === null) {
						continue
					}
					const next = rewrapCustodyValue(
						cipher,
						parsed.grant,
						aad(parsed.credential_id),
						direction,
					)
					if (next.status === "updated") {
						sql.exec(
							"UPDATE oauth_grants SET grant = ? WHERE credential_id = ?",
							next.value,
							parsed.credential_id,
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
