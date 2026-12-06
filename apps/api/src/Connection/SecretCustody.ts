import { CredentialAuth } from "@checkfu/sdk/Schemas"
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
	| { readonly status: "held"; readonly secret: HeldSecret }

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
		const raw = first("SELECT secret FROM secrets WHERE credential_id = ?", credentialId)
		const rawSecret = Option.getOrNull(decodeRawSecretRow(raw))
		if (rawSecret === null) {
			return { status: "missing" }
		}
		const opened = cipher.open(rawSecret.secret, aad(credentialId))
		if (!opened.ok) {
			return { status: "locked" }
		}
		const scoped = Option.getOrNull(decodeHeld(opened.value))
		return scoped === null ? { status: "missing" } : { status: "held", secret: scoped }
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
				const encoded = encodeHeld({
					auth: previous?.secret.auth ?? secret.auth,
					token: secret.token,
				})
				sql.exec(
					`INSERT INTO secrets (credential_id, secret) VALUES (?, ?) ON CONFLICT (credential_id) ${conflict}`,
					credentialId,
					cipher.seal(encoded, aad(credentialId)),
				)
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
