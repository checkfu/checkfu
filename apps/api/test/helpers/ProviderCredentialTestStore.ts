import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import type { ProviderCredentialAdminCalls } from "../../src/Connection/ProviderCredentialRegistry.ts"
import { makeProviderCredentials } from "../../src/Connection/ProviderCredentials.ts"
import { makeCustodyDatabase, testCustodyEncryption } from "./CustodyDatabase.ts"

export const makeProviderCredentialTestStore = () => {
	const db = makeCustodyDatabase()
	let now = Date.parse("2026-12-01T00:00:00.000Z")
	const store = makeProviderCredentials(
		db.sql,
		fetch,
		() => now++,
		testCustodyEncryption("provider-credentials"),
	)
	const registry: ProviderCredentialAdminCalls = {
		listProviderCredentials: (cursor, limit, workspaceId) =>
			Effect.sync(() => store.list(cursor, limit, workspaceId)),
		getProviderCredential: (id, workspaceId) => Effect.sync(() => store.get(id, workspaceId)),
		createProviderCredential: (
			id,
			provider,
			name,
			metadata,
			secret,
			fingerprint,
			definition,
			workspaceId,
		) =>
			Effect.sync(() =>
				store.create(
					id,
					provider,
					name,
					metadata,
					Redacted.make(secret),
					fingerprint,
					workspaceId,
					definition,
				),
			),
		updateProviderCredential: (id, change, workspaceId) =>
			Effect.sync(() => store.update(id, change, workspaceId)),
		deleteProviderCredential: (id, workspaceId) => Effect.sync(() => store.remove(id, workspaceId)),
		dispatchJudgment: () => Effect.succeed({ status: 403, text: "" }),
	}
	return { registry, store, close: () => db.close() }
}
