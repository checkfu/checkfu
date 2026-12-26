import * as Effect from "effect/Effect"
import type { OAuthClientRegistryCalls } from "../../src/Connection/OAuthClientRegistry.ts"
import { makeConnectSignIns, makeOAuthClients } from "../../src/Connection/OAuthClients.ts"
import { makeCustodyDatabase, testCustodyEncryption } from "./CustodyDatabase.ts"

export const makeOAuthClientTestStore = (now: () => number = Date.now) => {
	const databases: Array<ReturnType<typeof makeCustodyDatabase>> = []
	const open = (scope: string) => {
		const db = makeCustodyDatabase()
		databases.push(db)
		return { db, encryption: testCustodyEncryption(scope) }
	}
	const registryDb = open("oauth-clients")
	let clock = Date.parse("2026-12-01T00:00:00.000Z")
	const store = makeOAuthClients(registryDb.db.sql, () => clock++, registryDb.encryption)
	const vaults = new Map<string, ReturnType<typeof makeConnectSignIns>>()
	const signIns = (vaultId: string) => {
		const existing = vaults.get(vaultId)
		if (existing !== undefined) {
			return existing
		}
		const { db, encryption } = open(vaultId)
		const made = makeConnectSignIns(db.sql, now, encryption)
		vaults.set(vaultId, made)
		return made
	}
	const registry: OAuthClientRegistryCalls = {
		listOAuthClients: (...args) => Effect.sync(() => store.list(...args)),
		getOAuthClient: (...args) => Effect.sync(() => store.get(...args)),
		createOAuthClient: (...args) => Effect.sync(() => store.create(...args)),
		updateOAuthClient: (...args) => Effect.sync(() => store.update(...args)),
		deleteOAuthClient: (...args) => Effect.sync(() => store.remove(...args)),
		eraseOAuthClients: (...args) => Effect.sync(() => store.eraseWorkspace(...args)),
		oauthClientForService: (...args) => Effect.sync(() => store.forService(...args)),
		recordConnectSignIn: (...args) => Effect.sync(() => store.recordSignIn(...args)),
		beginConnectSignIn: (vaultId, attempt) => Effect.sync(() => signIns(vaultId).begin(attempt)),
		takeConnectSignIn: (vaultId, id, nonce) => Effect.sync(() => signIns(vaultId).take(id, nonce)),
	}
	return {
		registry,
		rows: () => Array.from(registryDb.db.sql.exec("SELECT * FROM oauth_clients_v1")),
		failures: () =>
			Array.from(registryDb.db.sql.exec("SELECT * FROM oauth_client_sign_in_failures_v1")),
		close: () => {
			for (const db of databases) {
				db.close()
			}
		},
	}
}
