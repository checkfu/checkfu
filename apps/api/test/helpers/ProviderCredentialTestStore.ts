import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import type { ProviderCredentialAdminCalls } from "../../src/Connection/ProviderCredentialRegistry.ts"
import { makeProviderCredentials } from "../../src/Connection/ProviderCredentials.ts"
import { makeCustodyDatabase } from "./CustodyDatabase.ts"

export const makeProviderCredentialTestStore = () => {
	const db = makeCustodyDatabase()
	let now = Date.parse("2026-12-01T00:00:00.000Z")
	const store = makeProviderCredentials(db.sql, fetch, () => now++)
	const registry: ProviderCredentialAdminCalls = {
		listProviderCredentials: (cursor, limit) => Effect.sync(() => store.list(cursor, limit)),
		getProviderCredential: (id) => Effect.sync(() => store.get(id)),
		createProviderCredential: (id, provider, name, metadata, secret, fingerprint) =>
			Effect.sync(() =>
				store.create(id, provider, name, metadata, Redacted.make(secret), fingerprint),
			),
		updateProviderCredential: (id, change) => Effect.sync(() => store.update(id, change)),
		deleteProviderCredential: (id) => Effect.sync(() => store.remove(id)),
		dispatchJudgment: () => Effect.succeed({ status: 403, text: "" }),
	}
	return { registry, close: () => db.close() }
}
