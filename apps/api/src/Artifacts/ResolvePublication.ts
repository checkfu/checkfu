import { ArtifactId } from "@checkfu/domain/Artifact"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import type { ArtifactPublicationVisibility } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Mac from "effect/crypto/Mac"
import * as Effect from "effect/Effect"
import type { ArtifactVersionNotReady, ResolvedPublication } from "../Api.ts"
import { parsePublicationAddress } from "../Content/ArtifactLink.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantArtifactRecord } from "../Tenant/TenantStore.ts"
import { ArtifactManifestAt } from "./ResolveArtifactVersion.ts"

const utf8 = new TextEncoder()

export const PublicationVisibilityEnabled = Context.Reference<boolean>(
	"@checkfu/api/PublicationVisibilityEnabled",
	{ defaultValue: () => true },
)

export const decodePublicationVisibility = (
	visibility: TenantArtifactRecord["publication_visibility"],
): ArtifactPublicationVisibility => (visibility === "workspace" ? "private" : "public")

export const encodePublicationVisibility = (
	visibility: ArtifactPublicationVisibility,
): TenantArtifactRecord["publication_visibility"] =>
	visibility === "private" ? "workspace" : "public"

export interface PublishedArtifact {
	readonly id: ArtifactId
	readonly state: TenantArtifactRecord
	readonly version: number
}

export const PublishedAt = Effect.gen(function* () {
	const tenants = yield* TenantClient
	return (address: string): Effect.Effect<PublishedArtifact | null> =>
		Effect.gen(function* () {
			const parsed = parsePublicationAddress(address)
			if (parsed === null) {
				return null
			}
			const id = ArtifactId.make(parsed.artifactId)
			const state = yield* tenants.getArtifactById(id)
			if (state === null || state.status !== "active" || state.publication_token === "") {
				return null
			}
			const held = utf8.encode(state.publication_token)
			if (!Mac.timingSafeEqual(held, utf8.encode(parsed.token))) {
				return null
			}
			return {
				id,
				state,
				version: state.pinned_version === 0 ? state.version : state.pinned_version,
			}
		})
})

export const publicationVisibility = Effect.map(PublicationVisibilityEnabled, (enabled) => ({
	ownsVisibility: enabled,
	read: (
		_id: ArtifactId,
		state: TenantArtifactRecord,
	): Effect.Effect<ArtifactPublicationVisibility> =>
		Effect.succeed(decodePublicationVisibility(state.publication_visibility)),
}))

export const PublicationResolver = Effect.gen(function* () {
	const publishedAt = yield* PublishedAt
	const manifestAt = yield* ArtifactManifestAt
	const { read: readVisibility } = yield* publicationVisibility
	return (address: string): Effect.Effect<ResolvedPublication | null, ArtifactVersionNotReady> =>
		Effect.gen(function* () {
			const found = yield* publishedAt(address)
			if (found === null) {
				return null
			}
			const manifest = yield* manifestAt(found.id, found.state, found.version)
			if (manifest === null) {
				return null
			}
			return {
				artifact_id: found.id,
				manifest,
				visibility: yield* readVisibility(found.id, found.state),
				workspace_id: WorkspaceId.make(found.state.workspace_id),
			}
		})
})
