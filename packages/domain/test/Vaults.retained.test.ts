import * as Domain from "@alchemy.run/domain"
import type { AggregateStore, PolicyStore, ViewStore } from "@alchemy.run/domain/Platform"
import { expect, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { ListingStore } from "../src/Listing/ListingStore.ts"
import { ArchiveCredential } from "../src/Vault/ArchiveCredential.command.ts"
import { ArchiveCredentialDecision } from "../src/Vault/ArchiveCredential.decision.ts"
import { CredentialCreated } from "../src/Vault/CreateCredential.command.ts"
import { Credential, CredentialStateSnapshot } from "../src/Vault/Credential.aggregate.ts"
import { CredentialSecrets } from "../src/Vault/CredentialSecrets.external.ts"
import { CredentialUrlClaim } from "../src/Vault/CredentialUrlClaim.aggregate.ts"
import { CredentialView } from "../src/Vault/CredentialView.view.ts"
import { PublishVaultWebhookEvents } from "../src/Vault/PublishVaultWebhookEvents.policy.ts"
import { Vault } from "../src/Vault/Vault.aggregate.ts"
import { VaultView } from "../src/Vault/VaultView.view.ts"
import { decodeCredentialAuth } from "../src/Vault/VaultTypes.ts"
import { Vaults, VaultsHandlersLive } from "../src/Vaults.model.ts"
import { WebhookEvents } from "../src/Webhook/WebhookEvents.external.ts"
import type { WebhookEventPublication } from "../src/Webhook/WebhookEvents.external.ts"
import { urlClaimOf } from "./UrlClaim.ts"

const credential = Credential.ref("vcrd_retained")
const vault = Vault.ref("vlt_retained")
const target = "https://mcp.example.test/résumé?room=read%20only"
const originalClaim = urlClaimOf(vault.id, target)
const retainedAuth = { type: "static_bearer", mcp_server_url: target } as const
const scopedAuth = {
	type: "static_secret",
	scope: { match: "exact", targets: [target] },
	send: { type: "header", name: "Authorization", value: "Bearer {token}" },
} as const

const creation = {
	_tag: "vault_credential.created",
	vault_id: vault.id,
	display_name: "Retained credential",
	previous: "vcrd_previous",
	auth: retainedAuth,
} as const

const retainedState = {
	status: "active",
	vault_id: vault.id,
	mcp_server_url: target,
	previous: creation.previous,
	custody: "held",
} as const

it("decodes a retained creation fact and emits the current fact at the same claim", () => {
	const codec = Schema.toCodecJson(CredentialCreated)
	const event = Schema.decodeSync(codec)(creation)
	expect(event).toBeInstanceOf(CredentialCreated)
	expect(event.url_claim).toBe(originalClaim)
	expect(decodeCredentialAuth(event.auth)).toEqual(Option.some(scopedAuth))
	expect(Schema.encodeSync(codec)(event)).toEqual({
		...creation,
		auth: event.auth,
		url_claim: originalClaim,
	})
})

it("reads both retained snapshot formats and keeps the scoped encoding", () => {
	const codec = Schema.toCodecJson(CredentialStateSnapshot)
	const decode = Schema.decodeUnknownSync(codec)
	const write = Schema.encodeSync(codec)
	const recovered = decode({ schema_version: 1, state: retainedState })
	expect(recovered).toEqual({
		status: "active",
		vault_id: vault.id,
		previous: creation.previous,
		custody: "held",
		url_claim: originalClaim,
		auth: expect.any(String),
	})
	expect(decodeCredentialAuth(recovered.auth)).toEqual(Option.some(scopedAuth))
	expect(decode({ schema_version: 1, state: recovered })).toEqual(recovered)
	expect(write(recovered)).toEqual({ schema_version: 1, state: recovered })
	expect(decode(write(recovered))).toEqual(recovered)

	const empty = decode({
		schema_version: 1,
		state: { status: "", vault_id: "", mcp_server_url: "", previous: "", custody: "" },
	})
	expect(empty).toEqual(Credential.definition.initial)
})

it("reads a retained credential view with its original timestamps", () => {
	const view = {
		id: credential.id,
		type: "vault_credential",
		vault_id: vault.id,
		auth: retainedAuth,
		display_name: creation.display_name,
		custody: "held",
		created_at: "2026-01-01T00:00:00.000Z",
		updated_at: "2026-01-02T00:00:00.000Z",
		archived_at: null,
	}
	const schema = CredentialView.definition.state
	if (schema === undefined) {
		throw new Error("Credential view schema is missing")
	}
	const codec = Schema.toCodecJson(schema)
	const recovered = Schema.decodeSync(codec)(view)
	if (recovered === null) {
		throw new Error("Credential view did not decode")
	}
	expect(decodeCredentialAuth(recovered.auth)).toEqual(Option.some(scopedAuth))
	expect(Schema.encodeSync(codec)(recovered)).toEqual({ ...view, auth: recovered.auth })
})

it.live(
	"replays retained Vault and credential facts and delivers queued webhooks with their original IDs",
	() => {
		const stores = new Map<string, AggregateStore>()
		let credentialViewStore: ViewStore | undefined
		let vaultViewStore: ViewStore | undefined
		let webhookPolicyStore: PolicyStore | undefined
		const publications: Array<WebhookEventPublication> = []
		const published = Deferred.makeUnsafe<void>()
		const platform = Layer.effect(
			Domain.Platform,
			Effect.map(Domain.Platform, (native) =>
				Domain.Platform.of({
					...native,
					model: (model) =>
						Effect.map(native.model(model), (host) => ({
							...host,
							aggregate: (aggregate, kit) =>
								Effect.tap(host.aggregate(aggregate, kit), (store) =>
									Effect.sync(() => {
										stores.set(aggregate.aggregateName, store)
									}),
								),
							view: (view, kit) =>
								Effect.tap(host.view(view, kit), (store) =>
									Effect.sync(() => {
										if (view === CredentialView) {
											credentialViewStore = store
										}
										if (view === VaultView) {
											vaultViewStore = store
										}
									}),
								),
							policy: (policy, kit) =>
								Effect.tap(host.policy(policy, kit), (store) =>
									Effect.sync(() => {
										if (policy === PublishVaultWebhookEvents) {
											webhookPolicyStore = store
										}
									}),
								),
						})),
				}),
			),
		).pipe(Layer.provide(Domain.InMemory))
		const model = Vaults.layer(
			VaultsHandlersLive.pipe(
				Layer.provide([
					ListingStore.memory,
					Layer.succeed(WebhookEvents, {
						publish: (event) =>
							Effect.gen(function* () {
								publications.push(event)
								if (publications.length === 2) {
									yield* Deferred.succeed(published, undefined)
								}
							}),
					}),
				]),
				Layer.provide(
					CredentialSecrets.toLayer(
						Effect.succeed({
							put: () => Effect.succeed({ refused: null }),
							erase: () => Effect.void,
							seal: () => Effect.void,
						}),
					),
				),
			),
		).pipe(Layer.provide(platform))
		return Effect.gen(function* () {
			const seed = stores.get("Credential")?.seed
			const seedVault = stores.get("Vault")?.seed
			const seedClaim = stores.get("CredentialUrlClaim")?.seed
			const policy = webhookPolicyStore
			const projection = credentialViewStore
			const vaultProjection = vaultViewStore
			if (!seed || !seedVault || !seedClaim || !policy || !projection || !vaultProjection) {
				return yield* Effect.die("Vault journals, views or webhook policy are missing")
			}
			const stream = `Credential/${credential.id}`
			const envelope = {
				id: credential.id,
				stream,
				seq: 1,
				at: Date.parse("2026-01-01T00:00:00Z"),
				commandId: "retained-create",
			}
			const delivery = { source: stream, seq: 1, origin: "Credential", envelope }
			const held = { _tag: "vault_credential.secret_stored" }
			const viewDelivery = {
				...delivery,
				target: { kind: "view", name: "CredentialView" } as const,
				key: credential.id,
				history: true,
			}
			yield* projection.receive(credential.id, [
				{ ...viewDelivery, tag: creation._tag, event: creation },
				{
					...viewDelivery,
					tag: held._tag,
					event: held,
					seq: 2,
					envelope: { ...envelope, seq: 2, commandId: "retained-confirm" },
				},
			])
			const vaultCreation = { _tag: "vault.created", display_name: "Retained vault" }
			const vaultHistory = [
				vaultCreation,
				{ _tag: "vault.renamed", display_name: "Retained vault renamed" },
				{ _tag: "vault.credential_attached", credential_id: credential.id },
				{ _tag: "vault.credential_storage_counted", credential_id: credential.id },
			]
			const vaultStream = `Vault/${vault.id}`
			yield* seedVault(vault.id, vaultHistory)
			yield* vaultProjection.receive(
				vault.id,
				vaultHistory.map((event, index) => ({
					source: vaultStream,
					seq: index + 1,
					origin: "Vault",
					envelope: {
						id: vault.id,
						stream: vaultStream,
						seq: index + 1,
						at: envelope.at + index,
						commandId: `retained-vault-${index + 1}`,
					},
					target: { kind: "view", name: "VaultView" },
					key: vault.id,
					tag: event._tag,
					event,
					history: true,
				})),
			)
			yield* seedClaim(originalClaim, [
				{ _tag: "vault_credential_url.claimed", credential_id: credential.id },
			])
			yield* seed(credential.id, [creation, held])
			expect(yield* (yield* Vault).get(vault)).toMatchObject({
				display_name: "Retained vault renamed",
				metadata: "{}",
				configuration_version: 1,
			})
			const rebuiltVault = yield* (yield* VaultView).get(vault, {
				atLeast: { stream: vaultStream, version: vaultHistory.length },
				timeout: "5 seconds",
			})
			expect(Option.getOrThrow(rebuiltVault)).toMatchObject({
				id: vault.id,
				display_name: "Retained vault renamed",
				metadata: "{}",
				custody: { storing: 0, held: 1, erasing: 0 },
				archived_at: null,
			})
			const state = yield* (yield* Credential).get(credential)
			const view = yield* (yield* CredentialView).get(credential, {
				atLeast: { stream, version: 2 },
				timeout: "5 seconds",
			})
			expect(state).toMatchObject({ vault_id: vault.id, url_claim: originalClaim, custody: "held" })
			expect(Option.getOrThrow(view)).toMatchObject({
				auth: state.auth,
				custody: "held",
				id: credential.id,
			})
			yield* policy.receive({
				...delivery,
				target: { kind: "policy", name: "PublishVaultWebhookEvents" },
				key: stream,
				tag: creation._tag,
				event: creation,
			})
			yield* policy.receive({
				source: vaultStream,
				seq: 1,
				origin: "Vault",
				envelope: { ...envelope, id: vault.id, stream: vaultStream },
				target: { kind: "policy", name: "PublishVaultWebhookEvents" },
				key: vaultStream,
				tag: vaultCreation._tag,
				event: vaultCreation,
			})
			yield* Deferred.await(published).pipe(Effect.timeout("5 seconds"))
			expect(publications).toHaveLength(2)
			expect(publications).toEqual(
				expect.arrayContaining([
					{
						event_id: `evt_vault_credential_${credential.id}_1`,
						event_type: creation._tag,
						occurred_at: envelope.at,
						resource_type: "vault_credential",
						resource_id: credential.id,
						vault_id: vault.id,
					},
					{
						event_id: `evt_vault_${vault.id}_1`,
						event_type: vaultCreation._tag,
						occurred_at: envelope.at,
						resource_type: "vault",
						resource_id: vault.id,
					},
				]),
			)

			const archive = yield* ArchiveCredentialDecision
			const command = { vault_id: vault.id, credential_id: credential.id }
			const otherClaim = urlClaimOf(vault.id, "https://mcp.example.test/other")
			const denied = yield* Effect.result(
				archive.send(new ArchiveCredential({ ...command, url_claim: otherClaim })),
			)
			expect(denied).toMatchObject({ _tag: "Failure", failure: { _tag: "CredentialNotFound" } })
			const claims = yield* CredentialUrlClaim
			expect(yield* claims.get(originalClaim)).toEqual({ holder: credential.id })
			yield* archive.send(new ArchiveCredential({ ...command, url_claim: originalClaim }))
			expect(yield* claims.get(originalClaim)).toEqual({ holder: "" })
			expect(yield* (yield* Credential).get(credential)).toMatchObject({
				status: "archived",
				url_claim: originalClaim,
			})
		}).pipe(Effect.provide(model.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))))
	},
)
