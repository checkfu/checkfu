import { vaultProjectDefinition } from "@checkfu/sdk/ResourceConfiguration"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { tokenProblem } from "@checkfu/sdk/CredentialTarget"
import {
	CREDENTIAL_FORMAT_HEADER,
	bearerCredentialTarget,
} from "@checkfu/sdk/CredentialRepresentation"
import type { CredentialFormat } from "@checkfu/sdk/CredentialRepresentation"
import { BearerCredentialResource, ERRORS } from "@checkfu/sdk/Api"
import type { VaultCredential } from "@checkfu/sdk/Api"
import type { CredentialAuth } from "@checkfu/sdk/Schemas"
import { ArchiveCredential } from "@checkfu/domain/Vault/ArchiveCredential.command"
import { ArchiveCredentialDecision } from "@checkfu/domain/Vault/ArchiveCredential.decision"
import { ArchiveVault } from "@checkfu/domain/Vault/ArchiveVault.command"
import { ConfirmCredentialStored } from "@checkfu/domain/Vault/ConfirmCredentialStored.command"
import { ConfirmCredentialStoredDecision } from "@checkfu/domain/Vault/ConfirmCredentialStored.decision"
import { CreateCredential } from "@checkfu/domain/Vault/CreateCredential.command"
import { CreateCredentialDecision } from "@checkfu/domain/Vault/CreateCredential.decision"
import { CreateVault } from "@checkfu/domain/Vault/CreateVault.command"
import { Credential } from "@checkfu/domain/Vault/Credential.aggregate"
import { CredentialId } from "@checkfu/domain/Vault/Credential.id"
import {
	CredentialUrlClaimId,
	credentialClaimId,
} from "@checkfu/domain/Vault/CredentialUrlClaim.aggregate"
import { CredentialArchivedError } from "@checkfu/domain/Vault/CredentialArchived.rejection"
import { CredentialSecrets } from "@checkfu/domain/Vault/CredentialSecrets.external"
import { CredentialView } from "@checkfu/domain/Vault/CredentialView.view"
import type { CredentialViewSnapshot } from "@checkfu/domain/Vault/CredentialView.view"
import {
	CredentialAuthText,
	decodeCredentialAuth,
	encodeCredentialAuth,
} from "@checkfu/domain/Vault/VaultTypes"
import { DeleteCredential } from "@checkfu/domain/Vault/DeleteCredential.command"
import { DeleteCredentialDecision } from "@checkfu/domain/Vault/DeleteCredential.decision"
import { DeleteVault } from "@checkfu/domain/Vault/DeleteVault.command"
import { makeSealVaultSecrets } from "@checkfu/domain/Vault/SealVaultSecrets"
import { makeRevokeCredentialSecret } from "@checkfu/domain/Vault/RevokeCredentialSecret"
import { RotateCredential } from "@checkfu/domain/Vault/RotateCredential.command"
import { RotateCredentialDecision } from "@checkfu/domain/Vault/RotateCredential.decision"
import { UpdateCredential } from "@checkfu/domain/Vault/UpdateCredential.command"
import { UpdateCredentialDecision } from "@checkfu/domain/Vault/UpdateCredential.decision"
import { UpdateVault, VaultConfigurationConflict } from "@checkfu/domain/Vault/UpdateVault.command"
import { Vault } from "@checkfu/domain/Vault/Vault.aggregate"
import { VaultId } from "@checkfu/domain/Vault/Vault.id"
import { VaultArchivedError } from "@checkfu/domain/Vault/VaultArchived.rejection"
import { VaultView } from "@checkfu/domain/Vault/VaultView.view"
import type { VaultSnapshot } from "@checkfu/domain/Vault/VaultView.view"
import { encodeResourceMetadata, resourceMetadataFields } from "@checkfu/domain/ResourceMetadata"
import * as Context from "effect/Context"
import * as Redacted from "effect/Redacted"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import type * as Duration from "effect/Duration"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { CheckfuApi } from "./Api.ts"
import { makeVaultListers } from "./Listing.ts"
import { applyMetadataPatch } from "./ResourceMetadata.ts"
import {
	reusedKey,
	bestEffortAfterCommit,
	canonicalJsonDigest,
	commitForStream,
	createIdentity,
	handled,
	orCommitted,
	recordedAt,
	retryAfterCommit,
	present,
	reject,
	sha256Json,
} from "./HttpHelpers.ts"

export const VaultReadWaitTimeout = Context.Reference<Duration.Input>(
	"@checkfu/api/VaultReadWaitTimeout",
	{ defaultValue: () => "5 seconds" },
)

const latest = <C>(...receipts: ReadonlyArray<ReadonlyArray<C>>): ReadonlyArray<C> =>
	receipts.findLast((commits) => commits.length > 0) ?? []

const vaultResource = ({ metadata, ...snapshot }: VaultSnapshot) => ({
	...snapshot,
	...resourceMetadataFields(metadata),
})

const authorization = (encoded: string) =>
	Option.match(decodeCredentialAuth(encoded), {
		onNone: () => reject(503, "The credential authorization could not be read."),
		onSome: Effect.succeed,
	})

const exposed = ({ metadata, ...snapshot }: CredentialViewSnapshot) =>
	Effect.map(authorization(snapshot.auth), (auth) => ({
		...snapshot,
		auth,
		...resourceMetadataFields(metadata),
	}))

const unsupportedCredentialFormat = reject(
	406,
	"This credential requires the scoped response format. Send Checkfu-Credential-Format: scoped or upgrade your client.",
)

const isUnsupportedCredentialFormat = Schema.is(ERRORS[406])

type UnsupportedCredentialFormat = (typeof ERRORS)[406]["Type"]

const handledCredential = <A, E, R>(effect: Effect.Effect<A, E | UnsupportedCredentialFormat, R>) =>
	Effect.catchIf(effect, isUnsupportedCredentialFormat, Effect.fail, (error) =>
		handled(Effect.fail(error)),
	)

const checkCredentialFormat = (format: CredentialFormat | undefined, auth: CredentialAuth) =>
	format === "scoped" || bearerCredentialTarget(auth) !== undefined
		? Effect.void
		: unsupportedCredentialFormat

const encodeBearerCredential = Schema.encodeSync(Schema.toCodecJson(BearerCredentialResource))

const asBearerCredential = ({ auth, ...credential }: VaultCredential) => {
	const target = bearerCredentialTarget(auth)
	return target === undefined
		? unsupportedCredentialFormat
		: Effect.sync(() =>
				encodeBearerCredential({
					...credential,
					auth: { type: "static_bearer", mcp_server_url: target },
				}),
			)
}

const renderCredential = (
	credential: VaultCredential,
	format: CredentialFormat | undefined,
	status = 200,
) =>
	format === "scoped"
		? Effect.succeed(credential)
		: Effect.map(asBearerCredential(credential), (body) =>
				HttpServerResponse.jsonUnsafe(body, { status }),
			)

export const VaultsLive = HttpApiBuilder.group(CheckfuApi, "vaults", (handlers) =>
	Effect.gen(function* () {
		const vaults = yield* Vault
		const vaultViews = yield* VaultView
		const credentials = yield* Credential
		const credentialViews = yield* CredentialView
		const createCredential = yield* CreateCredentialDecision
		const archiveCredential = yield* ArchiveCredentialDecision
		const deleteCredential = yield* DeleteCredentialDecision
		const rotateCredential = yield* RotateCredentialDecision
		const updateCredential = yield* UpdateCredentialDecision
		const confirmStored = yield* ConfirmCredentialStoredDecision
		const secrets = yield* CredentialSecrets
		const inRuntime = Effect.provideService(RuntimeContext, yield* RuntimeContext)
		const revokeSecret = yield* makeRevokeCredentialSecret
		const sealSecrets = yield* makeSealVaultSecrets
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom
		const list = yield* makeVaultListers

		const requireVault = (id: VaultId) =>
			Effect.gen(function* () {
				const committed = yield* vaults.get(id)
				if (committed.status === "" || committed.status === "deleted") {
					return yield* reject(404, `Vault ${id} not found.`)
				}
				return committed
			})

		const expectedConfiguration = Effect.fnUntraced(function* (
			id: VaultId,
			sha256: string | undefined,
			patchesMetadata = false,
		) {
			if (sha256 === undefined && !patchesMetadata) {
				return undefined
			}
			const { display_name, metadata, configuration_version } = yield* requireVault(id)
			if (sha256 !== undefined) {
				const config = vaultProjectDefinition({ display_name, ...resourceMetadataFields(metadata) })
				const hash = yield* canonicalJsonDigest(digest, config)
				if (hash !== sha256) {
					return yield* new VaultConfigurationConflict({ vault_id: id })
				}
			}
			return { configuration_version, metadata }
		})

		const requireCredential = (vaultId: VaultId, id: CredentialId) =>
			Effect.gen(function* () {
				yield* requireVault(vaultId)
				const committed = yield* credentials.get(id)
				const { auth } = committed
				if (
					auth === "" ||
					committed.status === "" ||
					committed.status === "deleted" ||
					committed.vault_id !== vaultId
				) {
					return yield* reject(404, `Credential ${id} not found.`)
				}
				return { ...committed, auth }
			})

		const claimOf = (vaultId: VaultId, id: CredentialId) =>
			Effect.gen(function* () {
				const committed = yield* credentials.get(id)
				return committed.status === "" || committed.vault_id !== vaultId
					? yield* reject(404, `Credential ${id} not found.`)
					: CredentialUrlClaimId.make(committed.url_claim)
			})

		const readVault = (id: VaultId) =>
			Effect.gen(function* () {
				const ref = Vault.ref(id)
				const found = Option.getOrNull(yield* vaultViews.get(ref))
				if (found !== null) {
					return found
				}
				const timeout = yield* VaultReadWaitTimeout
				const projected = yield* vaultViews.waitFor(ref, { type: "vault" }, { timeout })
				return projected ?? (yield* reject(503, `Vault ${id} projection is not ready.`))
			}).pipe(Effect.map(vaultResource))

		const readCredential = (id: CredentialId) =>
			Effect.gen(function* () {
				const ref = Credential.ref(id)
				const found = Option.getOrNull(yield* credentialViews.get(ref))
				if (found !== null) {
					return yield* exposed(found)
				}
				const timeout = yield* VaultReadWaitTimeout
				const projected = yield* credentialViews.waitFor(
					ref,
					{ type: "vault_credential" },
					{ timeout },
				)
				return projected === null
					? yield* reject(503, `Credential ${id} projection is not ready.`)
					: yield* exposed(projected)
			})

		const committedVault = (id: VaultId) =>
			Effect.gen(function* () {
				const state = yield* requireVault(id)
				if (state.created_at === 0) {
					return yield* retryAfterCommit(`Vault ${id} is not readable yet.`)
				}
				return {
					id,
					type: "vault" as const,
					display_name: state.display_name,
					metadata: state.metadata,
					custody: { storing: state.storing, held: state.held, erasing: state.erasing },
					created_at: recordedAt(state.created_at),
					updated_at: recordedAt(state.updated_at),
					archived_at: state.archived_at === null ? null : recordedAt(state.archived_at),
				} satisfies VaultSnapshot
			})

		const committedCredential = (vaultId: VaultId, id: CredentialId, displayName?: string | null) =>
			Effect.gen(function* () {
				const state = yield* requireCredential(vaultId, id)
				const notReadable = retryAfterCommit(`Credential ${id} is not readable yet.`)
				if (state.created_at === 0 || state.custody === "") {
					return yield* notReadable
				}
				const named =
					displayName === undefined
						? Option.getOrNull(yield* credentialViews.get(Credential.ref(id)))
						: { display_name: displayName }
				if (named === null) {
					return yield* notReadable
				}
				return {
					id,
					type: "vault_credential" as const,
					vault_id: vaultId,
					auth: CredentialAuthText.make(state.auth),
					display_name: named.display_name,
					custody: state.custody,
					metadata: state.metadata,
					created_at: recordedAt(state.created_at),
					updated_at: recordedAt(state.updated_at),
					archived_at: state.archived_at === null ? null : recordedAt(state.archived_at),
				} satisfies CredentialViewSnapshot
			})

		const vaultAfter = (
			id: VaultId,
			receipt: { readonly stream: string; readonly version: number },
		) =>
			vaultViews
				.get(Vault.ref(id), { atLeast: receipt })
				.pipe(orCommitted(Effect.asSome(committedVault(id))))

		const credentialAfter = (
			vaultId: VaultId,
			id: CredentialId,
			commits: ReadonlyArray<{ readonly stream: string; readonly version: number }>,
			displayName?: string | null,
		) => {
			const commit = commitForStream(commits, `Credential/${id}`)
			return credentialViews
				.get(Credential.ref(id), commit === undefined ? {} : { atLeast: commit })
				.pipe(orCommitted(Effect.asSome(committedCredential(vaultId, id, displayName))))
		}

		const revoked = (vaultId: VaultId, id: CredentialId) =>
			Effect.flatMap(credentials.get(id), ({ custody }) =>
				custody === "erased"
					? Effect.succeed(true)
					: revokeSecret(vaultId, id).pipe(
							inRuntime,
							Effect.as(true),
							Effect.catchTag("CredentialSecretsUnavailable", () => Effect.succeed(false)),
							Effect.catchDefect((defect) =>
								Effect.as(
									Effect.logWarning("Credential secret erasure left to its policy", id, defect),
									false,
								),
							),
						),
			)

		const sealed = (id: VaultId) =>
			Effect.flatMap(vaults.get(id), (state) =>
				state.sealed
					? Effect.succeed(true)
					: sealSecrets(id).pipe(
							inRuntime,
							Effect.as(true),
							Effect.catchTag("CredentialSecretsUnavailable", () => Effect.succeed(false)),
							Effect.catchDefect((defect) =>
								Effect.as(Effect.logWarning("Vault seal left to its policy", id, defect), false),
							),
						),
			)

		const erasedCredential = (vaultId: VaultId, id: CredentialId, confirmed: boolean) =>
			Effect.gen(function* () {
				const projected = confirmed
					? yield* credentialViews
							.waitFor(
								Credential.ref(id),
								{ custody: "erased" },
								{ timeout: yield* VaultReadWaitTimeout },
							)
							.pipe(Effect.catchTag("WaitTimeout", () => Effect.succeed(null)))
					: null
				if (projected !== null) {
					return yield* exposed(projected)
				}
				const committed = yield* credentials.get(id)
				const parent = yield* vaults.get(vaultId)
				return [
					committed.status === "",
					committed.status === "deleted",
					committed.vault_id !== vaultId,
					parent.status === "",
					parent.status === "deleted",
				].some(Boolean)
					? yield* reject(404, `Credential ${id} not found.`)
					: yield* exposed(yield* committedCredential(vaultId, id))
			})

		const stored = (vault_id: VaultId, credential_id: CredentialId) =>
			confirmStored
				.send(new ConfirmCredentialStored({ vault_id, credential_id }))
				.pipe(
					Effect.catchDefect(() =>
						reject(
							503,
							`Credential ${credential_id} holds its token, but that was not recorded. Send the token again.`,
						),
					),
				)

		return handlers
			.handle("create", ({ payload, headers }) =>
				Effect.gen(function* () {
					const { display_name, metadata } = vaultProjectDefinition(payload).body
					const identity = yield* createIdentity(digest, random, {
						resource: "vault",
						prefix: "vlt",
						key: headers["idempotency-key"],
						body: { display_name, ...(metadata === undefined ? {} : { metadata }) },
					})
					const id = VaultId.make(identity.id)
					const receipt = yield* vaults
						.send(
							new CreateVault({
								vault_id: id,
								display_name,
								...(metadata === undefined ? {} : { metadata: encodeResourceMetadata(metadata) }),
							}),
							identity.options,
						)
						.pipe(Effect.catchTag("VaultAlreadyExists", () => reusedKey))
					const result = yield* vaultAfter(id, receipt)
					return vaultResource(
						yield* present(result, 404, `Vault ${id} was deleted after creation committed.`),
					)
				}).pipe(handled),
			)
			.handle("list", ({ query }) =>
				list
					.vaults("vault", query, (id) =>
						Effect.gen(function* () {
							const vaultId = VaultId.make(id)
							yield* requireVault(vaultId)
							return yield* readVault(vaultId)
						}),
					)
					.pipe(handled),
			)
			.handle("get", ({ params }) =>
				Effect.gen(function* () {
					yield* requireVault(params.vault_id)
					return yield* readVault(params.vault_id)
				}).pipe(handled),
			)
			.handle("update", ({ params, payload }) =>
				Effect.gen(function* () {
					const id = params.vault_id
					const expected = yield* expectedConfiguration(
						id,
						payload.precondition?.configuration_sha256,
						payload.metadata !== undefined,
					)
					const metadata =
						payload.metadata === undefined || expected === undefined
							? undefined
							: yield* applyMetadataPatch(expected.metadata, payload.metadata)
					const receipt = yield* vaults.send(
						new UpdateVault({
							vault_id: id,
							...(expected === undefined
								? {}
								: { expected_configuration_version: expected.configuration_version }),
							changes: {
								...(payload.display_name === undefined || payload.display_name === null
									? {}
									: { display_name: payload.display_name }),
								...(metadata === undefined || metadata === expected?.metadata ? {} : { metadata }),
							},
						}),
					)
					const result = yield* vaultAfter(id, receipt)
					return vaultResource(yield* present(result, 404, `Vault ${id} not found.`))
				}).pipe(handled),
			)
			.handle("delete", ({ params }) =>
				Effect.gen(function* () {
					const id = params.vault_id
					yield* vaults.send(new DeleteVault({ vault_id: id }))
					yield* sealed(id)
					return { id, type: "vault_deleted" as const }
				}).pipe(handled),
			)
			.handle("archive", ({ params, query }) =>
				Effect.gen(function* () {
					const id = params.vault_id
					const expected = yield* expectedConfiguration(id, query.configuration_sha256)
					const receipt = yield* vaults.send(
						new ArchiveVault({
							vault_id: id,
							...(expected === undefined
								? {}
								: { expected_configuration_version: expected.configuration_version }),
						}),
					)
					yield* sealed(id)
					if (receipt.events.length === 0) {
						yield* requireVault(id)
						const projected = Option.getOrNull(yield* vaultViews.get(Vault.ref(id)))
						return vaultResource(projected?.archived_at ? projected : yield* committedVault(id))
					}
					const result = yield* vaultAfter(id, receipt)
					return vaultResource(yield* present(result, 404, `Vault ${id} not found.`))
				}).pipe(handled),
			)
			.handle("createCredential", ({ params, payload, headers }) =>
				Effect.gen(function* () {
					const format = headers[CREDENTIAL_FORMAT_HEADER]
					yield* requireVault(params.vault_id)
					const { token, ...auth } = payload.auth
					const refused = tokenProblem(auth.send, Redacted.value(token))
					if (refused !== undefined) {
						return yield* reject(400, refused)
					}
					const display_name = payload.display_name ?? null
					const metadata =
						payload.metadata === undefined ? undefined : encodeResourceMetadata(payload.metadata)
					yield* checkCredentialFormat(format, auth)
					const identity = yield* createIdentity(digest, random, {
						resource: "vault_credential",
						prefix: "vcrd",
						key: headers["idempotency-key"],
						scope: [params.vault_id],
						body: {
							vault_id: params.vault_id,
							auth,
							display_name,
							...(metadata === undefined ? {} : { metadata }),
							token: yield* sha256Json(digest, ["vault_credential.token", Redacted.value(token)]),
						},
					})
					const id = CredentialId.make(identity.id)
					const receipt = yield* createCredential
						.send(
							new CreateCredential({
								vault_id: params.vault_id,
								credential_id: id,
								auth: encodeCredentialAuth(auth),
								display_name,
								url_claim: yield* credentialClaimId(params.vault_id, id, auth),
								...(metadata === undefined ? {} : { metadata }),
							}),
							identity.options,
						)
						.pipe(
							Effect.catchTags({
								CredentialAlreadyExists: () => reusedKey,
								CredentialClaimTaken: () =>
									auth.scope.match === "exact"
										? reject(
												409,
												"The vault already holds an active credential for this MCP server URL.",
												{
													code: ERROR_CODES.credentialUrlTaken,
												},
											)
										: reusedKey,
							}),
						)
					yield* secrets
						.put({
							vault_id: params.vault_id,
							credential_id: id,
							secret: token,
							auth,
							mode: "create",
						})
						.pipe(
							inRuntime,
							Effect.catchTag("CredentialSecretsUnavailable", () =>
								reject(
									503,
									`Credential ${id} was created, but its token was not stored. Send the token again: ${
										identity.options === undefined
											? "update the credential with it"
											: "retry this request with the same Idempotency-Key"
									}.`,
								),
							),
						)
					const confirmed = yield* stored(params.vault_id, id)
					const result = yield* credentialAfter(
						params.vault_id,
						id,
						latest(receipt.commits, confirmed.commits),
						display_name,
					)
					const snapshot = yield* present(
						result,
						404,
						`Credential ${id} was deleted after creation committed.`,
					)
					return yield* renderCredential(yield* exposed(snapshot), format, 201)
				}).pipe(handledCredential),
			)
			.handle("listCredentials", ({ params, query, headers }) =>
				Effect.gen(function* () {
					yield* requireVault(params.vault_id)
					const page = yield* list.credentials(
						"vault_credential",
						{ ...query, agent_id: params.vault_id },
						(id) =>
							Effect.gen(function* () {
								const credentialId = CredentialId.make(id)
								yield* requireCredential(params.vault_id, credentialId)
								return yield* readCredential(credentialId)
							}),
					)
					if (headers[CREDENTIAL_FORMAT_HEADER] === "scoped") {
						return page
					}
					const data = yield* Effect.forEach(page.data, asBearerCredential)
					return HttpServerResponse.jsonUnsafe({ ...page, data })
				}).pipe(handledCredential),
			)
			.handle("getCredential", ({ params, headers }) =>
				Effect.gen(function* () {
					yield* requireCredential(params.vault_id, params.credential_id)
					return yield* renderCredential(
						yield* readCredential(params.credential_id),
						headers[CREDENTIAL_FORMAT_HEADER],
					)
				}).pipe(handledCredential),
			)
			.handle("updateCredential", ({ params, payload, headers }) =>
				Effect.gen(function* () {
					const format = headers[CREDENTIAL_FORMAT_HEADER]
					const vault_id = params.vault_id
					const id = params.credential_id
					const token = payload.token
					if (token === undefined && format !== "scoped") {
						const committed = yield* requireCredential(vault_id, id)
						yield* checkCredentialFormat(format, yield* authorization(committed.auth))
					}
					const metadata =
						payload.metadata === undefined
							? undefined
							: yield* applyMetadataPatch(
									(yield* requireCredential(vault_id, id)).metadata,
									payload.metadata,
								)
					let earlier: ReadonlyArray<{ readonly stream: string; readonly version: number }> = []
					if (token !== undefined) {
						const committed = yield* requireCredential(vault_id, id)
						if (committed.custody !== "held" && committed.custody !== "storing") {
							return yield* new CredentialArchivedError({ credential_id: id })
						}
						const storedAuth = yield* authorization(committed.auth)
						yield* checkCredentialFormat(format, storedAuth)
						if ((yield* vaults.get(vault_id)).status !== "active") {
							return yield* new VaultArchivedError({ vault_id })
						}
						const unusable = tokenProblem(storedAuth.send, Redacted.value(token))
						if (unusable !== undefined) {
							return yield* reject(400, unusable)
						}
						const put = yield* secrets
							.put({
								vault_id,
								credential_id: id,
								secret: token,
								auth: storedAuth,
								mode: "replace",
							})
							.pipe(
								inRuntime,
								Effect.catchTag("CredentialSecretsUnavailable", () =>
									reject(503, "Credential storage is unavailable. Send the token again."),
								),
							)
						if (put.refused !== null) {
							return yield* reject(409, `Credential ${id} no longer holds a secret.`)
						}
						const confirmed = yield* stored(vault_id, id)
						const rotated = yield* rotateCredential
							.send(new RotateCredential({ vault_id, credential_id: id }))
							.pipe(
								Effect.catchDefect(() =>
									reject(
										503,
										`Credential ${id} holds the new token, but the rotation was not recorded. Send the token again.`,
									),
								),
							)
						earlier = latest(confirmed.commits, rotated.commits)
					}
					const receipt = yield* updateCredential.send(
						new UpdateCredential({
							vault_id,
							credential_id: id,
							changes: {
								...(payload.display_name === undefined
									? {}
									: { display_name: payload.display_name }),
								...(metadata === undefined ? {} : { metadata }),
							},
						}),
					)
					const result = yield* credentialAfter(
						vault_id,
						id,
						latest(earlier, receipt.commits),
						payload.display_name,
					)
					const snapshot = yield* present(result, 404, `Credential ${id} not found.`)
					return yield* renderCredential(yield* exposed(snapshot), format)
				}).pipe(handledCredential),
			)
			.handle("deleteCredential", ({ params }) =>
				Effect.gen(function* () {
					const id = params.credential_id
					const receipt = yield* deleteCredential.send(
						new DeleteCredential({
							vault_id: params.vault_id,
							credential_id: id,
							url_claim: yield* claimOf(params.vault_id, id),
						}),
					)
					yield* revoked(params.vault_id, id)
					yield* credentialAfter(params.vault_id, id, receipt.commits).pipe(
						Effect.asVoid,
						bestEffortAfterCommit,
					)
					return { id, type: "vault_credential_deleted" as const }
				}).pipe(handled),
			)
			.handle("archiveCredential", ({ params, headers }) =>
				Effect.gen(function* () {
					const id = params.credential_id
					const format = headers[CREDENTIAL_FORMAT_HEADER]
					if (format !== "scoped") {
						const committed = yield* requireCredential(params.vault_id, id)
						yield* checkCredentialFormat(format, yield* authorization(committed.auth))
					}
					yield* archiveCredential.send(
						new ArchiveCredential({
							vault_id: params.vault_id,
							credential_id: id,
							url_claim: yield* claimOf(params.vault_id, id),
						}),
					)
					const confirmed = yield* revoked(params.vault_id, id)
					const result = yield* erasedCredential(params.vault_id, id, confirmed)
					return yield* renderCredential(result, format)
				}).pipe(handledCredential),
			)
	}),
)
