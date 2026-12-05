import { BEARER_SEND } from "@checkfu/sdk/CredentialTarget"
import { parsedUrl } from "@checkfu/sdk/CredentialTargetUrl"
import { CredentialAuth, McpServerUrl } from "@checkfu/sdk/Schemas"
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

export const CUSTODY_TABLES = {
	secrets:
		"CREATE TABLE IF NOT EXISTS secrets (credential_id TEXT PRIMARY KEY, secret TEXT NOT NULL)",
	tombstones: "CREATE TABLE IF NOT EXISTS tombstones (credential_id TEXT PRIMARY KEY)",
	vault:
		"CREATE TABLE IF NOT EXISTS vault (id INTEGER PRIMARY KEY CHECK (id = 1), sealed INTEGER NOT NULL)",
} as const

export const HeldSecret = Schema.Struct({ auth: CredentialAuth, token: Schema.String })
export type HeldSecret = typeof HeldSecret.Type

export const PutMode = Schema.Literals(["create", "replace"])
export type PutMode = typeof PutMode.Type

export const PutOutcome = Schema.Struct({
	refused: Schema.NullOr(Schema.Literal("erased")),
})
export type PutOutcome = typeof PutOutcome.Type

const HeldSecretJson = Schema.fromJsonString(HeldSecret)
const encodeHeld = Schema.encodeSync(HeldSecretJson)
const decodeHeld = Schema.decodeUnknownOption(HeldSecretJson)

const RawSecretRow = Schema.Struct({
	secret: Schema.String,
})
const decodeRawSecretRow = Schema.decodeUnknownOption(RawSecretRow)
const RawSecretIdRow = Schema.Struct({
	credential_id: Schema.String,
	secret: Schema.String,
})
const decodeRawSecretIdRow = Schema.decodeUnknownOption(RawSecretIdRow)

export const LegacyHeldSecret = Schema.Struct({
	type: Schema.Literal("static_bearer"),
	token: Schema.String,
})

export const RetainedBearerTarget = McpServerUrl.check(
	Schema.makeFilter((target) => parsedUrl(target, true) !== undefined || "a valid MCP endpoint"),
)

const isRetainedBearerTarget = Schema.is(RetainedBearerTarget)

export const retainedBearerTargetOf = ({ scope, send }: CredentialAuth): string | undefined =>
	scope.match === "exact" &&
	send.type === "header" &&
	send.name.toLowerCase() === BEARER_SEND.name.toLowerCase() &&
	send.value === BEARER_SEND.value &&
	isRetainedBearerTarget(scope.targets[0])
		? scope.targets[0]
		: undefined

export const retainedBearer = (token: string, target: string): HeldSecret => ({
	auth: { type: "static_secret", scope: { match: "exact", targets: [target] }, send: BEARER_SEND },
	token,
})

const LegacyHeldSecretJson = Schema.fromJsonString(LegacyHeldSecret)
const encodeLegacyHeld = Schema.encodeSync(LegacyHeldSecretJson)
const decodeLegacyHeld = Schema.decodeUnknownOption(LegacyHeldSecretJson)
const decodeRawLegacyRow = Schema.decodeUnknownOption(
	Schema.Struct({ secret: Schema.String, target: RetainedBearerTarget }),
)

export interface CustodySql {
	readonly exec: (
		query: string,
		...bindings: ReadonlyArray<string | number | null>
	) => Iterable<object>
	readonly transaction: <A>(run: () => A) => A
}

export interface SecretCustodyChanges {
	readonly replaced: (credentialId: string) => void
	readonly erased: (credentialId: string) => void
	readonly sealed: () => void
}

type HeldRow =
	| { readonly status: "missing" }
	| { readonly status: "locked" }
	| { readonly status: "held"; readonly secret: HeldSecret; readonly legacyTarget?: string }

export const makeSecretCustody = (
	sql: CustodySql,
	changes?: SecretCustodyChanges,
	encryption: CustodyEncryption = defaultCustodyEncryption,
) => {
	for (const table of Object.values(CUSTODY_TABLES)) {
		sql.exec(table)
	}
	const { cipher, scope } = encryption
	const aad = (credentialId: string) => `secret:${scope}:${credentialId}`
	// Existing connection objects can still have a required target column.
	const hasLegacyTarget = Array.from(sql.exec("PRAGMA table_info(secrets)")).some(
		(column) => "name" in column && column.name === "target",
	)
	const first = (query: string, ...bindings: ReadonlyArray<string>) => {
		for (const row of sql.exec(query, ...bindings)) {
			return row
		}
		return undefined
	}
	const gone = (credentialId: string): boolean =>
		first("SELECT 1 FROM vault WHERE sealed = 1") !== undefined ||
		first("SELECT 1 FROM tombstones WHERE credential_id = ?", credentialId) !== undefined
	const held = (credentialId: string): HeldRow => {
		const raw = first(
			hasLegacyTarget
				? "SELECT secret, target FROM secrets WHERE credential_id = ?"
				: "SELECT secret FROM secrets WHERE credential_id = ?",
			credentialId,
		)
		const rawSecret = Option.getOrNull(decodeRawSecretRow(raw))
		if (rawSecret === null) {
			return { status: "missing" }
		}
		const opened = cipher.open(rawSecret.secret, aad(credentialId))
		if (!opened.ok) {
			return { status: "locked" }
		}
		const scoped = Option.getOrNull(decodeHeld(opened.value))
		if (scoped !== null) {
			return { status: "held", secret: scoped }
		}
		const rawLegacy = Option.getOrNull(decodeRawLegacyRow(raw))
		const legacy = rawLegacy === null ? null : Option.getOrNull(decodeLegacyHeld(opened.value))
		if (rawLegacy === null || legacy === null) {
			return { status: "missing" }
		}
		return {
			status: "held",
			legacyTarget: rawLegacy.target,
			secret: retainedBearer(legacy.token, rawLegacy.target),
		}
	}
	const read = (credentialId: string): HeldSecret | null => {
		if (gone(credentialId)) {
			return null
		}
		const row = held(credentialId)
		return row.status === "held" ? row.secret : null
	}
	const locked = (credentialId: string): boolean =>
		!gone(credentialId) && held(credentialId).status === "locked"
	return {
		put: (credentialId: string, secret: HeldSecret, mode: PutMode): PutOutcome =>
			sql.transaction((): PutOutcome => {
				if (gone(credentialId)) {
					return { refused: "erased" }
				}
				const existing = held(credentialId)
				if (existing.status === "locked") {
					throw new Error(CREDENTIAL_LOCKED_MESSAGE)
				}
				const previous = mode === "replace" && existing.status === "held" ? existing : null
				const conflict =
					mode === "replace" ? "DO UPDATE SET secret = excluded.secret" : "DO NOTHING"
				// Earlier harness revisions can read a new exact bearer in a retained table.
				// Rotation keeps the representation and target of the existing row.
				const legacyTarget =
					previous?.legacyTarget ??
					(hasLegacyTarget && mode === "create" ? retainedBearerTargetOf(secret.auth) : undefined)
				const encoded =
					legacyTarget === undefined
						? encodeHeld({ auth: previous?.secret.auth ?? secret.auth, token: secret.token })
						: encodeLegacyHeld({ type: "static_bearer", token: secret.token })
				const sealed = cipher.seal(encoded, aad(credentialId))
				if (hasLegacyTarget) {
					sql.exec(
						`INSERT INTO secrets (credential_id, secret, target) VALUES (?, ?, ?) ON CONFLICT (credential_id) ${conflict}`,
						credentialId,
						sealed,
						legacyTarget ?? "",
					)
				} else {
					sql.exec(
						`INSERT INTO secrets (credential_id, secret) VALUES (?, ?) ON CONFLICT (credential_id) ${conflict}`,
						credentialId,
						sealed,
					)
				}
				if (mode === "replace") {
					changes?.replaced(credentialId)
				}
				if (mode === "create" && held(credentialId).status !== "held") {
					throw new Error("The stored credential could not be read.")
				}
				return { refused: null }
			}),
		erase: (credentialId: string): void => {
			sql.transaction(() => {
				sql.exec("DELETE FROM secrets WHERE credential_id = ?", credentialId)
				sql.exec("INSERT OR IGNORE INTO tombstones (credential_id) VALUES (?)", credentialId)
				changes?.erased(credentialId)
			})
		},
		seal: (): void => {
			sql.transaction(() => {
				sql.exec("DELETE FROM secrets")
				sql.exec("DELETE FROM tombstones")
				sql.exec(
					"INSERT INTO vault (id, sealed) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET sealed = 1",
				)
				changes?.sealed()
			})
		},
		rewrap: (direction: CustodyRewrapDirection): CustodyRewrapResult =>
			sql.transaction(() => {
				let updated = 0
				let skipped = 0
				let lockedCount = 0
				for (const row of sql.exec("SELECT credential_id, secret FROM secrets")) {
					const parsed = Option.getOrNull(decodeRawSecretIdRow(row))
					if (parsed === null) {
						continue
					}
					const next = rewrapCustodyValue(
						cipher,
						parsed.secret,
						aad(parsed.credential_id),
						direction,
					)
					if (next.status === "updated") {
						sql.exec(
							"UPDATE secrets SET secret = ? WHERE credential_id = ?",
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
		ended: gone,
		locked,
		read,
	}
}

export type SecretCustody = ReturnType<typeof makeSecretCustody>
