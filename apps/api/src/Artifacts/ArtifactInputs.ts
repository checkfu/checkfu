import { refuseInput } from "../ResourceInputError.ts"
import type { ArtifactId } from "@checkfu/domain/Artifact"
import { MAX_SKILL_FILE_BYTES } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import { cacheArtifactManifests } from "./ArtifactManifestCache.ts"
import { ArtifactStore } from "./ArtifactStore.ts"
import { ArtifactManifestAt } from "./ResolveArtifactVersion.ts"
import { SkillReader } from "../Skills/SkillReader.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { stored } from "./ArtifactReadSupport.ts"

const SKILL_FILE = "SKILL.md"
const strictUtf8 = new TextDecoder("utf-8", { fatal: true })
const invalid = (message: string) => ({ ok: false as const, message })
const skillMarkdown = (bytes: Uint8Array) => {
	try {
		return strictUtf8.decode(bytes)
	} catch {
		return undefined
	}
}

export const makeArtifactInputs = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const manifestAt = yield* ArtifactManifestAt
	const store = yield* cacheArtifactManifests(yield* ArtifactStore)
	const skills = yield* SkillReader

	const isActiveArtifact = (artifactId: string) =>
		Effect.map(tenants.getArtifactById(artifactId), (record) => record?.status === "active")

	const artifactVersion = Effect.fn(function* (
		wanted: {
			readonly artifact_id: ArtifactId
			readonly version?: number
		},
		workspaceId?: WorkspaceId,
	) {
		const artifact =
			workspaceId === undefined
				? yield* tenants.getArtifactById(wanted.artifact_id)
				: yield* tenants.forTenant(workspaceId).getArtifactV2(wanted.artifact_id)
		if (
			artifact === null ||
			artifact.status !== "active" ||
			(workspaceId !== undefined && artifact.workspace_id !== workspaceId)
		) {
			return yield* refuseInput("missing", `Artifact ${wanted.artifact_id} not found.`, {
				resource_id: wanted.artifact_id,
			})
		}
		const version = wanted.version ?? artifact.version
		if (version > artifact.version) {
			return yield* refuseInput(
				"missing",
				`Artifact ${wanted.artifact_id} has no version ${version}.`,
			)
		}
		const manifest = yield* manifestAt(wanted.artifact_id, artifact, version).pipe(
			Effect.catchTag("ArtifactVersionNotReady", () =>
				refuseInput("unavailable", "Timed out waiting for view consistency."),
			),
		)
		if (manifest === null) {
			return yield* refuseInput("missing", `Artifact ${wanted.artifact_id} not found.`, {
				resource_id: wanted.artifact_id,
			})
		}
		return {
			artifact_id: wanted.artifact_id,
			version,
			manifest,
			name: artifact.name,
		}
	})

	const inspectSkill = Effect.fn(function* (pinned: {
		readonly artifact_id: ArtifactId
		readonly manifest: string
	}) {
		const gone = refuseInput("missing", `Artifact ${pinned.artifact_id} not found.`, {
			resource_id: pinned.artifact_id,
		})
		const manifest = yield* stored(store.getManifest(pinned.artifact_id, pinned.manifest))
		if (!(yield* isActiveArtifact(pinned.artifact_id))) {
			return yield* gone
		}
		if (manifest === null) {
			yield* Effect.logError("Artifact bytes are missing", {
				artifact_id: pinned.artifact_id,
				missing: `manifest ${pinned.manifest}`,
			})
			return yield* refuseInput("corrupt", "Failed to load artifact files.")
		}
		const file = manifest.files.find(({ path }) => path === SKILL_FILE)
		if (file === undefined) {
			return invalid(`it has no ${SKILL_FILE} at its root`)
		}
		if (file.size > MAX_SKILL_FILE_BYTES) {
			return invalid(
				`its ${SKILL_FILE} is ${file.size} bytes; the limit is ${MAX_SKILL_FILE_BYTES}`,
			)
		}
		const bytes = yield* stored(store.getBlob(pinned.artifact_id, file.sha256))
		if (bytes === null) {
			if (!(yield* isActiveArtifact(pinned.artifact_id))) {
				return yield* gone
			}
			yield* Effect.logError("Artifact bytes are missing", {
				artifact_id: pinned.artifact_id,
				missing: `blob ${file.sha256}`,
			})
			return yield* refuseInput("corrupt", "Failed to load artifact files.")
		}
		const markdown = skillMarkdown(bytes)
		if (markdown === undefined) {
			return invalid(`its ${SKILL_FILE} is not UTF-8 text`)
		}
		return yield* skills.read(markdown)
	})

	return { artifactVersion, inspectSkill }
})
