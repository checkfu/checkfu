import { ListingStore } from "@checkfu/domain/Listing/ListingStore"
import * as Domain from "@alchemy.run/domain"
import * as Model from "@alchemy.run/domain/Model"
import { Credential } from "@checkfu/domain/Vault/Credential.aggregate"
import { CredentialId } from "@checkfu/domain/Vault/Credential.id"
import { CredentialListingLive } from "@checkfu/domain/Vault/CredentialListing.projection"
import { ListCredentialsLive } from "@checkfu/domain/Vault/ListCredentials.query"
import { ListVaultsLive } from "@checkfu/domain/Vault/ListVaults.query"
import { PublishVaultWebhookEvents } from "@checkfu/domain/Vault/PublishVaultWebhookEvents.policy"
import {
	RetireReleasedCredentials,
	RetireReleasedCredentialsLive,
} from "@checkfu/domain/Vault/RetireReleasedCredentials.policy"
import {
	SettleCredentialSecret,
	SettleCredentialSecretLive,
} from "@checkfu/domain/Vault/SettleCredentialSecret.policy"
import { SealEndedVault, SealEndedVaultLive } from "@checkfu/domain/Vault/SealEndedVault.policy"
import { VaultListingLive } from "@checkfu/domain/Vault/VaultListing.projection"
import { Vaults, VaultsHandlersLive } from "@checkfu/domain/Vaults.model"
import { WebhookEventsNoop } from "@checkfu/domain/Webhook/WebhookEvents.external"
import type { WebhookEvents } from "@checkfu/domain/Webhook/WebhookEvents.external"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type * as Schedule from "effect/Schedule"
import {
	ConnectionCallFailed,
	CredentialSecretsLive,
	credentialAccessInVault,
	makeConnectionExecutorLayer,
} from "../../src/Connection/CredentialCustody.ts"
import { makeSecretCustody } from "../../src/Connection/SecretCustody.ts"
import { makeOAuthGrantStore } from "../../src/Connection/OAuthGrantStore.ts"
import { supplyOAuthGrant, suppliedOAuthSummary } from "../../src/Connection/SuppliedOAuth.ts"
import { vaultListingQueriesFrom } from "../../src/Http/Listing.ts"
import type { SecretCustody } from "../../src/Connection/SecretCustody.ts"
import { makeCustodyDatabase } from "./CustodyDatabase.ts"
import type { CustodyRows } from "./CustodyDatabase.ts"

interface InMemoryConnection {
	readonly custody: SecretCustody
	readonly grants: ReturnType<typeof makeOAuthGrantStore>
	readonly database: ReturnType<typeof makeCustodyDatabase>
}

const NOTHING: CustodyRows = { secrets: [], tombstones: [], sealed: false }

const StalledPoliciesLive = Layer.mergeAll(
	RetireReleasedCredentials.toLayer(Effect.succeed(() => Effect.never)),
	SealEndedVault.toLayer(Effect.succeed(() => Effect.never)),
	SettleCredentialSecret.toLayer(Effect.succeed(() => Effect.never)),
	PublishVaultWebhookEvents.toLayer(Effect.succeed(() => Effect.void)),
	VaultListingLive,
	ListVaultsLive,
	CredentialListingLive,
	ListCredentialsLive,
)

const RedeliveredPoliciesLive = (retry: Schedule.Schedule<unknown, unknown>) =>
	Layer.mergeAll(
		SealEndedVaultLive,
		RetireReleasedCredentials.toLayer(RetireReleasedCredentials, { retry }).pipe(
			Layer.provide(RetireReleasedCredentialsLive),
		),
		SettleCredentialSecret.toLayer(SettleCredentialSecret, { retry }).pipe(
			Layer.provide(SettleCredentialSecretLive),
		),
		PublishVaultWebhookEvents.toLayer(Effect.succeed(() => Effect.void)),
		VaultListingLive,
		ListVaultsLive,
		CredentialListingLive,
		ListCredentialsLive,
	)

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
		const custody = makeSecretCustody(database.sql, {
			replaced: (id) => grants.replaced(id),
			erased: (id) => grants.erased(id),
			sealed: () => grants.sealed(),
		})
		const grants = makeOAuthGrantStore(database.sql, custody)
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

	const handlers =
		options.policies === "stalled"
			? StalledPoliciesLive
			: options.policies === undefined
				? VaultsHandlersLive
				: RedeliveredPoliciesLive(options.policies.redeliver)
	const model = Vaults.layer(
		handlers.pipe(
			Layer.provide(ListingStore.memory),
			Layer.provide(options.webhookEvents ?? WebhookEventsNoop),
		),
	).pipe(
		Layer.provideMerge(CredentialSecretsLive),
		Layer.provideMerge(
			makeConnectionExecutorLayer({
				put: (vaultId, id, secret, mode) =>
					call(mode === "create" ? "put" : "replace", vaultId, id, (custody) =>
						custody.put(id, secret, mode),
					),
				putOAuth: (vaultId, id, auth, grant, mode) =>
					call(mode === "create" ? "putOAuth" : "replaceOAuth", vaultId, id, (_, connection) =>
						supplyOAuthGrant(connection.database.sql, id, auth, grant, mode),
					),
				oauthSummary: (vaultId, id) =>
					call("oauthSummary", vaultId, id, (_, connection) =>
						suppliedOAuthSummary(connection.grants.read(id)),
					),
				erase: (vaultId, id) =>
					call("erase", vaultId, id, (custody) => custody.erase(id), eraseBlocked.has(id)),
				seal: (vaultId) => call("seal", vaultId, null, (custody) => custody.seal()),
			}),
		),
		Layer.provide(Domain.InMemory),
	)

	let internals: Model.Internals["Service"] | undefined
	const layer = Layer.mergeAll(
		model,
		vaultListingQueriesFrom(model),
		Layer.effectDiscard(
			Effect.map(Model.Internals, (found) => {
				internals = found
			}),
		).pipe(Layer.provide(model)),
	)

	return {
		layer,
		calls,
		unreachable,
		eraseBlocked,
		storedEvents: (aggregate: "Vault" | "Credential" | "CredentialUrlClaim", id: string) =>
			Effect.suspend(() => {
				const read = internals?.aggregates.get(aggregate)?.events
				return read === undefined
					? Effect.die(new Error(`no stored events for ${aggregate}`))
					: read(id)
			}),
		secretOf: (credentialId: string): string | null => read(credentialId)?.token ?? null,
		credentialUsable: (credentialId: string) =>
			Effect.gen(function* () {
				const credentials = yield* Credential
				const { vault_id } = yield* credentials.get(CredentialId.make(credentialId))
				const access = yield* credentialAccessInVault(vault_id, credentialId)
				return (
					access === "held" &&
					(connections.get(vault_id)?.custody.read(credentialId) ?? null) !== null
				)
			}),
		targetOf: (credentialId: string): string | null =>
			read(credentialId)?.auth.scope.targets[0] ?? null,
		rowsOf: (credentialId: string): CustodyRows => databaseOf(credentialId)?.rows() ?? NOTHING,
		storedWith: (credentialId: string): string => databaseOf(credentialId)?.stored() ?? "",
		custodyOf: (vaultId: string): SecretCustody => open(vaultId).custody,
		loseGrant: (credentialId: string): boolean => {
			const vaultId = vaultOf.get(credentialId)
			const grants = vaultId === undefined ? undefined : open(vaultId).grants
			const read = grants?.read(credentialId)
			return read?.type === "held" && grants !== undefined
				? grants.lose(credentialId, read.grant.lifecycle.epoch, { reason: "invalid_grant", at: 0 })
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
