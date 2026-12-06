import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import type { ProviderCredentialAdminCalls } from "../../src/Connection/ProviderCredentialRegistry.ts"
import { makeProviderCredentials } from "../../src/Connection/ProviderCredentials.ts"
import { makeCustodyDatabase } from "./CustodyDatabase.ts"

const offline: typeof fetch = () => Promise.reject(new Error("No network in tests."))

export const makeProviderCredentialsMemory = (): ProviderCredentialAdminCalls => {
	const store = makeProviderCredentials(makeCustodyDatabase().sql, offline, Date.now)
	return {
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
}
