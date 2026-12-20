import { ApiKeyId, DEFAULT_WORKSPACE_ID, WorkspaceId } from "@checkfu/sdk/Schemas"
import type { ApiKey as ApiKeyResource } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Clock from "effect/Clock"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Base64Url from "effect/encoding/Base64Url"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Option from "effect/Option"
import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantNamedApiKeyRecord } from "../Tenant/TenantStore.ts"
import { CheckfuApi } from "./Api.ts"
import { NAMED_KEY_PREFIX, apiKeyIdOf, hashApiKey, rootOnly } from "./ApiKeyAuth.ts"
import { reject } from "./HttpHelpers.ts"

const apiKeyResource = (record: TenantNamedApiKeyRecord): ApiKeyResource => ({
	id: ApiKeyId.make(record.id),
	type: "api_key",
	name: record.name,
	hint: record.hint,
	status: record.status,
	workspace_id: record.workspace_id === "" ? null : WorkspaceId.make(record.workspace_id),
	created_at: DateTime.makeUnsafe(record.created_at),
	archived_at: record.status === "archived" ? DateTime.makeUnsafe(record.archived_at) : null,
	last_used_at: record.last_used_at === null ? null : DateTime.makeUnsafe(record.last_used_at),
	expires_at: record.expires_at === null ? null : DateTime.makeUnsafe(record.expires_at),
})

export const ApiKeysLive = HttpApiBuilder.group(CheckfuApi, "api_keys", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom
		const directory = tenants.directory

		const retrieve = (id: ApiKeyId) =>
			Effect.gen(function* () {
				const record = yield* directory.getNamedApiKey(id)
				if (record === null) {
					return yield* reject(404, `API key ${id} not found.`, { resource_id: id })
				}
				return apiKeyResource(record)
			})

		return handlers
			.handle("create", ({ payload }) =>
				rootOnly(
					Effect.gen(function* () {
						const name = payload.name.trim()
						const expires =
							payload.expires_at === undefined
								? undefined
								: Option.match(DateTime.make(payload.expires_at), {
										onNone: () => 0,
										onSome: DateTime.toEpochMillis,
									})
						if (expires !== undefined && expires <= (yield* Clock.currentTimeMillis)) {
							return yield* reject(
								400,
								`expires_at ${payload.expires_at} is not in the future. Send a later time, or leave expires_at out for a key that does not expire.`,
							)
						}
						const scopedWorkspace = payload.workspace_id
						if (scopedWorkspace !== undefined && scopedWorkspace !== DEFAULT_WORKSPACE_ID) {
							const ws = yield* directory.getWorkspace(scopedWorkspace)
							if (ws === null || ws.status === "erased") {
								return yield* reject(404, `Workspace ${scopedWorkspace} not found.`, {
									resource_id: scopedWorkspace,
								})
							}
							if (ws.status === "erasing") {
								return yield* reject(409, `Workspace ${scopedWorkspace} is being erased.`)
							}
						}
						const secret = `${NAMED_KEY_PREFIX}${Base64Url.encode(yield* random.randomBytes(32))}`
						const hash = yield* hashApiKey(digest, secret)
						const id = apiKeyIdOf(hash)
						const created = yield* directory.createNamedApiKey({
							id,
							name,
							hint: secret.slice(0, NAMED_KEY_PREFIX.length + 4),
							secret_hash: hash,
							workspace_id: scopedWorkspace ?? "",
							expires_at: expires ?? null,
						})
						yield* appendWorkspaceAudit({
							workspace_id: scopedWorkspace ?? DEFAULT_WORKSPACE_ID,
							action: "api_key.created",
							resource_id: id,
							detail: { name, workspace_id: scopedWorkspace ?? null },
						})
						return { ...apiKeyResource(created), secret }
					}),
				),
			)
			.handle("list", ({ query }) =>
				rootOnly(
					Effect.gen(function* () {
						const page = yield* directory.listNamedApiKeys({
							order: query.order ?? "desc",
							include_archived: query.include_archived ?? false,
							limit: query.limit ?? 50,
							...(query.workspace_id === undefined ? {} : { workspace_id: query.workspace_id }),
							...(query.page === undefined ? {} : { cursor: query.page }),
						})
						return {
							data: page.data.map(apiKeyResource),
							next_page: page.next_cursor,
						}
					}),
				),
			)
			.handle("get", ({ params }) => rootOnly(retrieve(params.api_key_id)))
			.handle("archive", ({ params }) =>
				rootOnly(
					Effect.gen(function* () {
						const before = yield* directory.getNamedApiKey(params.api_key_id)
						const archived = yield* directory.archiveNamedApiKey(params.api_key_id)
						if (archived === null) {
							return yield* reject(404, `API key ${params.api_key_id} not found.`, {
								resource_id: params.api_key_id,
							})
						}
						if (before?.status === "archived") {
							return apiKeyResource(archived)
						}
						yield* appendWorkspaceAudit({
							workspace_id:
								archived.workspace_id === ""
									? DEFAULT_WORKSPACE_ID
									: WorkspaceId.make(archived.workspace_id),
							action: "api_key.archived",
							resource_id: archived.id,
							detail: { name: archived.name },
						})
						return apiKeyResource(archived)
					}),
				),
			)
	}),
)
