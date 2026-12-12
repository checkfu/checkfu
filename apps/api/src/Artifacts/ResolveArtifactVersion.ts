import { ArtifactId } from "@checkfu/domain/Artifact"
import * as Effect from "effect/Effect"
import type { ArtifactVersionNotReady } from "../Api.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"

export interface ArtifactVersionState {
	readonly status: string
	readonly workspace_id: string
	readonly version: number
	readonly manifest: string
	readonly capabilities: string
}

const has = (state: ArtifactVersionState | null, version: number): state is ArtifactVersionState =>
	state !== null && state.status === "active" && version >= 1 && version <= state.version

export interface VersionAt {
	readonly manifest: string
	readonly capabilities: string
}

export const ArtifactVersionAt = Effect.gen(function* () {
	const tenants = yield* TenantClient
	return (
		id: ArtifactId,
		state: ArtifactVersionState | null,
		version: number,
	): Effect.Effect<VersionAt | null, ArtifactVersionNotReady> =>
		Effect.gen(function* () {
			if (!has(state, version)) {
				return null
			}
			if (version === state.version) {
				return { manifest: state.manifest, capabilities: state.capabilities }
			}
			const workspaceId =
				state.workspace_id !== "" ? state.workspace_id : yield* tenants.resolveArtifactWorkspace(id)
			const row = yield* tenants.forTenant(workspaceId).getArtifactVersionV2(id, version)
			if (row !== null) {
				return { manifest: row.manifest, capabilities: row.capabilities }
			}
			return null
		})
})

export const ArtifactManifestAt = Effect.map(
	ArtifactVersionAt,
	(versionAt) => (id: ArtifactId, state: ArtifactVersionState | null, version: number) =>
		Effect.map(versionAt(id, state, version), (found) => found?.manifest ?? null),
)

export const ArtifactVersionResolver = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const manifestAt = yield* ArtifactManifestAt
	return (
		artifactId: string,
		version: number,
	): Effect.Effect<string | null, ArtifactVersionNotReady> =>
		Effect.gen(function* () {
			if (artifactId === "" || !Number.isSafeInteger(version) || version < 1) {
				return null
			}
			const id = ArtifactId.make(artifactId)
			const state = yield* tenants.getArtifactById(id)
			return yield* manifestAt(id, state, version)
		})
})
