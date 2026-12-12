import { DatabaseSync } from "node:sqlite"
import type { SQLInputValue } from "node:sqlite"
import { BEARER_SEND } from "@checkfu/sdk/CredentialTarget"
import { makeAesGcmCustodyCipher } from "../../src/Connection/CustodyCipher.ts"
import type { CustodyEncryption } from "../../src/Connection/CustodyCipher.ts"
import type { CustodySql, HeldSecret } from "../../src/Connection/SecretCustody.ts"

const testCustodyCipher = makeAesGcmCustodyCipher({ keys: ["test-vault-key"] })

export const testCustodyEncryption = (scope = "test"): CustodyEncryption => ({
	cipher: testCustodyCipher,
	scope,
})

export const exactToken = (token: string, target: string): HeldSecret => ({
	token,
	auth: { type: "static_secret", scope: { match: "exact", targets: [target] }, send: BEARER_SEND },
})

export interface CustodyRows {
	readonly secrets: ReadonlyArray<string>
	readonly tombstones: ReadonlyArray<string>
	readonly sealed: boolean
}

export const makeCustodyDatabase = (path = ":memory:") => {
	const db = new DatabaseSync(path)
	let failNext: string | undefined
	let failNextCommit = false
	const sql: CustodySql = {
		exec: (query, ...bindings) => {
			if (failNext !== undefined && query.startsWith(failNext)) {
				failNext = undefined
				throw new Error(`stopped at ${query}`)
			}
			const statement = db.prepare(query)
			const values = bindings as ReadonlyArray<SQLInputValue>
			if (statement.columns().length > 0) {
				return statement.all(...values)
			}
			statement.run(...values)
			return []
		},
		transaction: (run) => {
			db.exec("BEGIN")
			try {
				const result = run()
				if (failNextCommit) {
					failNextCommit = false
					throw new Error("stopped before COMMIT")
				}
				db.exec("COMMIT")
				return result
			} catch (error) {
				db.exec("ROLLBACK")
				throw error
			}
		},
	}
	const ids = (query: string): ReadonlyArray<string> =>
		db
			.prepare(query)
			.all()
			.map((row) => String(row["credential_id"]))
	return {
		sql,
		close: () => db.close(),
		failAt: (statementPrefix: string) => {
			failNext = statementPrefix
		},
		failCommit: () => {
			failNextCommit = true
		},
		rows: (): CustodyRows => ({
			secrets: ids("SELECT credential_id FROM secrets ORDER BY credential_id"),
			tombstones: ids("SELECT credential_id FROM tombstones ORDER BY credential_id"),
			sealed: db.prepare("SELECT 1 FROM vault WHERE sealed = 1").all().length > 0,
		}),
		stored: (): string =>
			JSON.stringify(
				["secrets", "tombstones", "vault"].map((table) =>
					db.prepare(`SELECT * FROM ${table}`).all(),
				),
			),
	}
}
