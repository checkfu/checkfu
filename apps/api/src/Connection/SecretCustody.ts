import { CredentialAuth } from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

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

const SecretRow = Schema.Struct({
	secret: HeldSecretJson,
})
const decodeSecretRow = Schema.decodeUnknownOption(SecretRow)

export interface CustodySql {
	readonly exec: (
		query: string,
		...bindings: ReadonlyArray<string | number | null>
	) => Iterable<object>
	readonly transaction: <A>(run: () => A) => A
}

export const makeSecretCustody = (sql: CustodySql) => {
	for (const table of Object.values(CUSTODY_TABLES)) {
		sql.exec(table)
	}
	const first = (query: string, ...bindings: ReadonlyArray<string>) => {
		for (const row of sql.exec(query, ...bindings)) {
			return row
		}
		return undefined
	}
	const gone = (credentialId: string): boolean =>
		first("SELECT 1 FROM vault WHERE sealed = 1") !== undefined ||
		first("SELECT 1 FROM tombstones WHERE credential_id = ?", credentialId) !== undefined
	const held = (credentialId: string) =>
		Option.getOrNull(
			decodeSecretRow(first("SELECT secret FROM secrets WHERE credential_id = ?", credentialId)),
		)
	const read = (credentialId: string): HeldSecret | null => {
		const row = gone(credentialId) ? null : held(credentialId)
		return row?.secret ?? null
	}
	return {
		put: (credentialId: string, secret: HeldSecret, mode: PutMode): PutOutcome =>
			sql.transaction((): PutOutcome => {
				if (gone(credentialId)) {
					return { refused: "erased" }
				}
				if (mode === "replace") {
					const auth = held(credentialId)?.secret.auth ?? secret.auth
					sql.exec(
						"INSERT INTO secrets (credential_id, secret) VALUES (?, ?) ON CONFLICT (credential_id) DO UPDATE SET secret = excluded.secret",
						credentialId,
						encodeHeld({ auth, token: secret.token }),
					)
				} else {
					sql.exec(
						"INSERT INTO secrets (credential_id, secret) VALUES (?, ?) ON CONFLICT (credential_id) DO NOTHING",
						credentialId,
						encodeHeld(secret),
					)
					if (held(credentialId) === null) {
						throw new Error("The stored credential could not be read.")
					}
				}
				return { refused: null }
			}),
		erase: (credentialId: string): void => {
			sql.transaction(() => {
				sql.exec("DELETE FROM secrets WHERE credential_id = ?", credentialId)
				sql.exec("INSERT OR IGNORE INTO tombstones (credential_id) VALUES (?)", credentialId)
			})
		},
		seal: (): void => {
			sql.transaction(() => {
				sql.exec("DELETE FROM secrets")
				sql.exec("DELETE FROM tombstones")
				sql.exec(
					"INSERT INTO vault (id, sealed) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET sealed = 1",
				)
			})
		},
		ended: gone,
		read,
	}
}

export type SecretCustody = ReturnType<typeof makeSecretCustody>
