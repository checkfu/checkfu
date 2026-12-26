import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import type * as Digest from "effect/crypto/Digest"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import {
	idempotentCommandId,
	idempotentId,
	randomId,
	workspaceCreationScope,
} from "../ResourceIds.ts"

const prefixes = {
	agent: "agent",
	artifact: "art",
	automation: "auto",
	environment: "env",
	inbound_channel: "inc",
	file: "file",
	memory_store: "memstore",
	session: "sess",
	vault: "vlt",
	vault_credential: "vcrd",
} as const

type CreatedResource = keyof typeof prefixes

export const randomCreationId = (
	random: SecureRandom.SecureRandom["Service"],
	resource: CreatedResource,
) => randomId(random, prefixes[resource])

export { workspaceCreationScope }

const keyedCreationId = (
	digest: Digest.Digest["Service"],
	resource: CreatedResource,
	key: string,
	scope: ReadonlyArray<string>,
): Effect.Effect<string> => {
	const prefix = prefixes[resource]
	const operation = resource === "file" ? "upload" : "create"
	const id = idempotentId(digest, prefix, [operation, resource, "id", ...scope, key])
	const digits = resource === "inbound_channel" ? 24 : 32
	return resource === "artifact" || resource === "file" || resource === "inbound_channel"
		? Effect.map(id, (value) => value.slice(0, prefix.length + 1 + digits))
		: id
}

/** Derive the ID a hosted API will create before reserving ownership in the host. */
export const keyedWorkspaceCreationId = (
	digest: Digest.Digest["Service"],
	resource: Exclude<CreatedResource, "vault_credential">,
	key: string,
	workspaceId: WorkspaceId = DEFAULT_WORKSPACE_ID,
): Effect.Effect<string> =>
	keyedCreationId(digest, resource, key, workspaceCreationScope(workspaceId))

export const createIdentity = (
	digest: Digest.Digest["Service"],
	random: SecureRandom.SecureRandom["Service"],
	create: {
		readonly resource: Exclude<CreatedResource, "artifact" | "file">
		readonly key: string | undefined
		readonly body: unknown
		readonly scope?: ReadonlyArray<string>
	},
): Effect.Effect<{
	readonly id: string
	readonly options: { readonly commandId: string } | undefined
}> =>
	Effect.gen(function* () {
		if (create.key === undefined) {
			return { id: yield* randomCreationId(random, create.resource), options: undefined }
		}
		const id = yield* keyedCreationId(digest, create.resource, create.key, create.scope ?? [])
		const payload = create.body
		const commandId = yield* idempotentCommandId(digest, `create-${create.resource}`, [
			"create",
			create.resource,
			id,
			canonicalJson(
				payload !== null && typeof payload === "object" && !Array.isArray(payload)
					? Object.fromEntries(
							Object.entries(payload).filter(
								([, value]) => !(Array.isArray(value) && value.length === 0),
							),
						)
					: payload,
			),
		])
		return { id, options: { commandId } }
	})
