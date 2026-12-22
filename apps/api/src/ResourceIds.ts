import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import * as Digest from "effect/crypto/Digest"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import * as Hex from "effect/encoding/Hex"
import * as Effect from "effect/Effect"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"

const utf8Encoder = new TextEncoder()

export const randomId = (random: SecureRandom.SecureRandom["Service"], prefix: string) =>
	Effect.map(random.randomBytes(12), (bytes) => `${prefix}_${Hex.encode(bytes)}`)

export const canonicalJsonDigest = (digest: Digest.Digest["Service"], value: unknown) =>
	digest.digestHex(Digest.sha256, utf8Encoder.encode(canonicalJson(value)))

export const sha256Json = (
	digest: Digest.Digest["Service"],
	value: unknown,
): Effect.Effect<string> =>
	digest.digestHex(Digest.sha256, utf8Encoder.encode(JSON.stringify(value)))

export const idempotentId = (
	digest: Digest.Digest["Service"],
	prefix: string,
	scope: ReadonlyArray<unknown>,
): Effect.Effect<string> => Effect.map(sha256Json(digest, scope), (hash) => `${prefix}_${hash}`)

export const idempotentCommandId = (
	digest: Digest.Digest["Service"],
	prefix: string,
	scope: ReadonlyArray<unknown>,
): Effect.Effect<string> => Effect.map(sha256Json(digest, scope), (hash) => `${prefix}:${hash}`)

export const workspaceCreationScope = (workspaceId: WorkspaceId): ReadonlyArray<WorkspaceId> =>
	workspaceId === DEFAULT_WORKSPACE_ID ? [] : [workspaceId]
