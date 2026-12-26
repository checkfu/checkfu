import * as Effect from "effect/Effect"
import type { ProviderCredentialAdminCalls } from "../../src/Connection/ProviderCredentialRegistry.ts"
import { makeProviderCredentials } from "../../src/Connection/ProviderCredentials.ts"
import { makeCustodyDatabase, testCustodyEncryption } from "./CustodyDatabase.ts"

const offline: typeof fetch = () => Promise.reject(new TypeError("The test network is offline."))

export const makeProviderCredentialTestStore = (network: typeof fetch = offline) => {
	const db = makeCustodyDatabase()
	let now = Date.parse("2026-12-01T00:00:00.000Z")
	const store = makeProviderCredentials(
		db.sql,
		network,
		() => now++,
		testCustodyEncryption("provider-credentials"),
	)
	const registry: ProviderCredentialAdminCalls = {
		listProviderCredentials: (cursor, limit, workspaceId) =>
			Effect.sync(() => store.list(cursor, limit, workspaceId)),
		getProviderCredential: (id, workspaceId) => Effect.sync(() => store.get(id, workspaceId)),
		createProviderCredential: (...args) => Effect.promise(() => store.createChecked(...args)),
		updateProviderCredential: (id, change, workspaceId) =>
			Effect.promise(() => store.updateChecked(id, change, workspaceId)),
		listProviderModels: (workspaceId) => Effect.sync(() => store.listModels(workspaceId)),
		deleteProviderCredential: (id, workspaceId) => Effect.sync(() => store.remove(id, workspaceId)),
		eraseProviderCredentials: (...args) => Effect.sync(() => store.eraseWorkspace(...args)),
		dispatchJudgment: () => Effect.succeed({ status: 403, text: "" }),
	}
	return {
		registry,
		store,
		rows: () => Array.from(db.sql.exec("SELECT * FROM provider_credentials")),
		close: () => db.close(),
	}
}
