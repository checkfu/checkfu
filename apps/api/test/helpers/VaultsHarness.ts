import type { WebhookEvents } from "@checkfu/domain/Webhook"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type * as Schedule from "effect/Schedule"
import type { vaultsOver } from "@checkfu/pi/mcp"
import {
	ConnectionCallFailed,
	CredentialSecretsLive,
	credentialAccessInVault,
	makeConnectionExecutorLayer,
} from "../../src/Connection/CredentialCustody.ts"
import { makeOAuthCredentials } from "../../src/Connection/OAuthCredentials.ts"
import { makeSecretCustody } from "../../src/Connection/SecretCustody.ts"
import { makeVaultApi } from "../../src/Connection/VaultApi.ts"
import { makeVaultMcp } from "../../src/Connection/VaultMcp.ts"
import { makeOAuthGrantStore } from "../../src/Connection/OAuthGrantStore.ts"
import { supplyOAuthGrant, suppliedOAuthSummary } from "../../src/Connection/SuppliedOAuth.ts"
import {
	VaultCustodySettler,
	makeVaultCustodySettler,
} from "../../src/Connection/VaultCustodySettler.ts"
import type { SecretCustody } from "../../src/Connection/SecretCustody.ts"
import { TenantClient } from "../../src/Tenant/TenantClient.ts"
import { makeCustodyDatabase, testCustodyEncryption } from "./CustodyDatabase.ts"
import type { CustodyRows } from "./CustodyDatabase.ts"

interface InMemoryConnection {
	readonly custody: SecretCustody
	readonly grants: ReturnType<typeof makeOAuthGrantStore>
	readonly database: ReturnType<typeof makeCustodyDatabase>
}

const NOTHING: CustodyRows = { secrets: [], tombstones: [], sealed: false }

export const makeVaultsTestLayer = (
	options: {
		readonly policies?: "stalled" | { readonly redeliver: Schedule.Schedule<unknown, unknown> }
		readonly webhookEvents?: Layer.Layer<WebhookEvents>
	} = {},
) => {
	const connections = new Map<string, InMemoryConnection>()
	const vaultOf = new Map<string, string>()
	const unreachable = new Set<string>()
	const eraseBlocked = new Set<string>()
	const silent = new Set<string>()
	const calls: Array<{
		readonly operation: string
		readonly vaultId: string
		readonly credentialId: string | null
	}> = []

	const open = (vaultId: string): InMemoryConnection => {
		const existing = connections.get(vaultId)
		if (existing !== undefined) {
			return existing
		}
		const database = makeCustodyDatabase()
		const encryption = testCustodyEncryption(vaultId)
		const custody = makeSecretCustody(
			database.sql,
			{
				replaced: (id) => grants.replaced(id),
				erased: (id) => grants.erased(id),
				sealed: () => grants.sealed(),
			},
			encryption,
		)
		const grants = makeOAuthGrantStore(database.sql, custody, encryption)
		const connection: InMemoryConnection = { database, custody, grants }
		connections.set(vaultId, connection)
		return connection
	}

	const call = <A>(
		operation: string,
		vaultId: string,
		credentialId: string | null,
		run: (custody: SecretCustody, connection: InMemoryConnection) => A | Promise<A>,
		blocked = false,
	): Effect.Effect<A, ConnectionCallFailed> =>
		Effect.suspend(() => {
			calls.push({ operation, vaultId, credentialId })
			if (credentialId !== null) {
				vaultOf.set(credentialId, vaultId)
			}
			return blocked || unreachable.has(vaultId)
				? Effect.fail(new ConnectionCallFailed({ cause: "unreachable in test" }))
				: Effect.promise(async () => run(open(vaultId).custody, open(vaultId)))
		})

	const databaseOf = (credentialId: string) => {
		const vaultId = vaultOf.get(credentialId)
		return vaultId === undefined ? undefined : open(vaultId).database
	}
	const read = (credentialId: string) => {
		const vaultId = vaultOf.get(credentialId)
		return vaultId === undefined ? null : open(vaultId).custody.read(credentialId)
	}

	const connectionLayer = makeConnectionExecutorLayer({
		put: (vaultId, id, secret, mode) =>
			call(mode === "create" ? "put" : "replace", vaultId, id, (custody) =>
				custody.put(id, secret, mode),
			),
		putOAuth: (vaultId, id, auth, grant, mode) =>
			call(mode === "create" ? "putOAuth" : "replaceOAuth", vaultId, id, (_, connection) =>
				supplyOAuthGrant(connection.database.sql, id, auth, grant, mode, {
					encryption: testCustodyEncryption(vaultId),
				}),
			),
		oauthSummary: (vaultId, id) =>
			call("oauthSummary", vaultId, id, (_, connection) =>
				suppliedOAuthSummary(connection.grants.read(id)),
			),
		oauthStatus: (vaultId, id) =>
			call("oauthStatus", vaultId, id, async (_, connection) => {
				if (silent.has(vaultId)) {
					return new Promise<never>(() => {})
				}
				const read = connection.grants.read(id)
				return {
					state:
						read.type === "held" && read.grant.lifecycle.phase === "reauthorize"
							? "reconnect"
							: "connected",
				}
			}),
		erase: (vaultId, id) =>
			call("erase", vaultId, id, (custody) => custody.erase(id), eraseBlocked.has(id)),
		seal: (vaultId) => call("seal", vaultId, null, (custody) => custody.seal()),
	})

	const settlerLayer = Layer.effect(
		VaultCustodySettler,
		makeVaultCustodySettler(
			options.policies === "stalled"
				? { stalled: true }
				: options.policies === undefined
					? {}
					: { retry: options.policies.redeliver },
		),
	)

	const layer = Layer.mergeAll(CredentialSecretsLive, settlerLayer).pipe(
		Layer.provideMerge(connectionLayer),
	)

	return {
		layer,
		calls,
		unreachable,
		silent,
		eraseBlocked,
		secretOf: (credentialId: string): string | null => read(credentialId)?.token ?? null,
		credentialUsable: (credentialId: string) =>
			Effect.gen(function* () {
				const tenants = yield* TenantClient
				const vaultId = vaultOf.get(credentialId)
				if (vaultId === undefined) {
					return false
				}
				const cred = yield* tenants.getCredentialByVaultId(vaultId, credentialId)
				if (cred === null) {
					return false
				}
				const access = yield* credentialAccessInVault(cred.vault_id, credentialId)
				return (
					access === "held" &&
					(connections.get(cred.vault_id)?.custody.read(credentialId) ?? null) !== null
				)
			}),
		targetOf: (credentialId: string): string | null =>
			read(credentialId)?.auth.scope.targets[0] ?? null,
		rowsOf: (credentialId: string): CustodyRows => databaseOf(credentialId)?.rows() ?? NOTHING,
		storedWith: (credentialId: string): string => databaseOf(credentialId)?.stored() ?? "",
		/** A vault as a session's object calls it. */
		sessionVault:
			(network: typeof fetch): Parameters<typeof vaultsOver>[0] =>
			(vaultId) => {
				const { custody, grants } = open(vaultId)
				const { resolve } = makeOAuthCredentials(custody, grants, {
					fetch: network,
					now: Date.now,
					live: async () => true,
					retain: () => {},
				})
				const mcp = makeVaultMcp(custody, network, resolve)
				const api = makeVaultApi(custody, network, resolve)
				return {
					mcpList: mcp.list,
					mcpCall: mcp.call,
					mcpCancel: async () => {},
					apiCall: (credentialId, request) => api(credentialId, request),
				}
			},
		custodyOf: (vaultId: string): SecretCustody => open(vaultId).custody,
		loseGrant: (credentialId: string): boolean => {
			const vaultId = vaultOf.get(credentialId)
			const grants = vaultId === undefined ? undefined : open(vaultId).grants
			const current = grants?.read(credentialId)
			return current?.type === "held" && grants !== undefined
				? grants.lose(credentialId, current.grant.lifecycle.epoch, {
						reason: "invalid_grant",
						at: 0,
					})
				: false
		},
		grantOf: (credentialId: string) => {
			const vaultId = vaultOf.get(credentialId)
			return vaultId === undefined ? null : open(vaultId).grants.read(credentialId)
		},
		erased: (credentialId: string): boolean => {
			const rows = databaseOf(credentialId)?.rows() ?? NOTHING
			return (
				(rows.sealed || rows.tombstones.includes(credentialId)) &&
				!rows.secrets.includes(credentialId)
			)
		},
	}
}

export const VaultsTestLive = makeVaultsTestLayer().layer
