import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { canSealCustody, rewrapCustodyValue, sumRewrapResults } from "./CustodyCipher.ts"
import type {
	CustodyEncryption,
	CustodyRewrapDirection,
	CustodyRewrapResult,
} from "./CustodyCipher.ts"
import type { CustodySql } from "./SecretCustody.ts"

const decodeRow = Schema.decodeUnknownOption(
	Schema.Struct({ id: Schema.String, sealed: Schema.String }),
)

/** Seals, rotates or opens every sealed value a table holds. A row without a value is not counted. */
export const rewrapRows = (
	sql: CustodySql,
	cipher: CustodyEncryption["cipher"],
	aad: (id: string) => string,
	direction: CustodyRewrapDirection,
	table: { readonly name: string; readonly id: string; readonly sealed: string },
): CustodyRewrapResult =>
	sql.transaction(() => {
		const totals = { updated: 0, skipped: 0, locked: 0 }
		for (const row of sql.exec(
			`SELECT ${table.id} AS id, ${table.sealed} AS sealed FROM ${table.name}`,
		)) {
			const stored = Option.getOrNull(decodeRow(row))
			if (stored === null) {
				continue
			}
			const next = rewrapCustodyValue(cipher, stored.sealed, aad(stored.id), direction)
			if (next.status === "updated") {
				sql.exec(
					`UPDATE ${table.name} SET ${table.sealed} = ? WHERE ${table.id} = ?`,
					next.value,
					stored.id,
				)
			}
			totals[next.status] += 1
		}
		return totals
	})

/** Seals what the stores of one object still hold as plaintext. Does nothing without a key to seal with. */
export const sealPlaintext = (
	sql: CustodySql,
	encryption: CustodyEncryption,
	stores: (sql: CustodySql) => ReadonlyArray<{
		readonly rewrap: (direction: CustodyRewrapDirection) => CustodyRewrapResult
	}>,
): CustodyRewrapResult =>
	canSealCustody(encryption.cipher)
		? sql.transaction(() =>
				sumRewrapResults(
					stores({ exec: sql.exec, transaction: (run) => run() }).map((store) =>
						store.rewrap("seal"),
					),
				),
			)
		: { updated: 0, skipped: 0, locked: 0 }
