import { ArtifactId } from "@checkfu/domain/Artifact"
import { FileId } from "@checkfu/domain/File"
import { ArtifactPath, DEFAULT_WORKSPACE_ID, PositiveInt, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { signToken, verifyToken } from "../Session/SessionToken.ts"
import { TokenSigning } from "../Session/TokenSigning.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { reject } from "./HttpHelpers.ts"
import { publicOrigin } from "./PublicOrigin.ts"

const Target = Schema.Union([
	Schema.Struct({ group: Schema.Literal("files"), id: FileId }),
	Schema.Struct({
		group: Schema.Literal("artifacts"),
		id: ArtifactId,
		version: PositiveInt,
		file: ArtifactPath,
	}),
])
const decode = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			workspace: WorkspaceId,
			target: Target,
			expires: Schema.Int,
			sha256: Schema.String,
		}),
	),
)
const prefix = "dl1_"

/** Signs immutable download coordinates. */
export const makeDownloadLinks = Effect.gen(function* () {
	const signing = yield* Effect.serviceOption(TokenSigning)
	const { directory } = yield* TenantClient
	const currentKeys = Effect.gen(function* () {
		const keys = Option.isNone(signing) ? [] : yield* signing.value("download")
		return keys.length === 0 ? yield* reject(503, "Download link signing is unavailable.") : keys
	})
	const createAt = (
		origin: string,
		workspace: WorkspaceId,
		target: typeof Target.Type,
		sha256: string,
		seconds: number,
	) =>
		Effect.gen(function* () {
			const keys = yield* currentKeys
			const expires = (yield* Clock.currentTimeMillis) + seconds * 1000
			const token = yield* Effect.promise(() =>
				signToken(prefix, JSON.stringify({ workspace, target, sha256, expires }), keys),
			)
			const url = new URL(`/v1/${target.group}/${target.id}/download`, origin)
			url.searchParams.set("token", token)
			return { url: url.href, expires_at: DateTime.makeUnsafe(expires) }
		})
	const create = (
		workspace: WorkspaceId,
		target: typeof Target.Type,
		sha256: string,
		seconds: number,
	) =>
		Effect.gen(function* () {
			const origin = yield* publicOrigin
			return origin === undefined
				? yield* reject(503, "Download origin is unavailable.")
				: yield* createAt(origin, workspace, target, sha256, seconds)
		})
	const verify = (token: string, id: FileId | ArtifactId) =>
		Effect.gen(function* () {
			const keys = yield* currentKeys
			const claims = decode(yield* Effect.promise(() => verifyToken(prefix, token, keys)))
			if (
				Option.isNone(claims) ||
				claims.value.target.id !== id ||
				claims.value.expires <= (yield* Clock.currentTimeMillis)
			) {
				return yield* reject(404, "Invalid or expired download link.")
			}
			const { workspace } = claims.value
			if (workspace !== DEFAULT_WORKSPACE_ID) {
				// A deletion purges files last. Until then the link answers as if they were gone.
				const status = (yield* directory.getWorkspace(workspace))?.status
				if (status === "erasing" || status === "erased") {
					const kind = claims.value.target.group === "files" ? "File" : "Artifact"
					return yield* reject(404, `${kind} ${id} not found.`, { resource_id: id })
				}
			}
			return claims.value
		})
	return { create, createAt, verify }
})
