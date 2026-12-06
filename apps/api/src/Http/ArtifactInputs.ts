import { Artifact } from "@checkfu/domain/Artifact/Artifact.aggregate"
import type { ArtifactId } from "@checkfu/domain/Artifact/Artifact.id"
import { MAX_SKILL_FILE_BYTES } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import { PinnedArtifact } from "../Artifacts/PinnedArtifact.ts"
import { ArtifactManifestAt } from "../Artifacts/ResolveArtifactVersion.ts"
import { SkillReader } from "../Skills/SkillReader.ts"
import { stored } from "./ArtifactReadSupport.ts"
import { reject } from "./HttpHelpers.ts"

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
	const artifacts = yield* Artifact
	const manifestAt = yield* ArtifactManifestAt
	const pinnedArtifact = yield* PinnedArtifact
	const skills = yield* SkillReader

	const artifactVersion = Effect.fn(function* (
		wanted: {
			readonly artifact_id: ArtifactId
			readonly version?: number
		},
		workspaceId?: WorkspaceId,
	) {
		const artifact = yield* artifacts.get(wanted.artifact_id)
		if (
			artifact.status !== "active" ||
			(workspaceId !== undefined && artifact.workspace_id !== workspaceId)
		) {
			return yield* reject(404, `Artifact ${wanted.artifact_id} not found.`)
		}
		const version = wanted.version ?? artifact.version
		if (version > artifact.version) {
			return yield* reject(404, `Artifact ${wanted.artifact_id} has no version ${version}.`)
		}
		const manifest = yield* manifestAt(wanted.artifact_id, artifact, version).pipe(
			Effect.catchTag("ArtifactVersionNotReady", () =>
				reject(503, "Timed out waiting for view consistency."),
			),
		)
		if (manifest === null) {
			return yield* reject(404, `Artifact ${wanted.artifact_id} not found.`)
		}
		return {
			artifact_id: wanted.artifact_id,
			version,
			manifest,
			name: artifact.name,
		}
	})

	const inspectSkill = Effect.fn(
		function* (pinned: { readonly artifact_id: ArtifactId; readonly manifest: string }) {
			const gone = reject(404, `Artifact ${pinned.artifact_id} not found.`)
			const manifest = yield* stored(pinnedArtifact.manifest(pinned.artifact_id, pinned.manifest))
			if (manifest === null) {
				return yield* gone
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
			const bytes = yield* stored(pinnedArtifact.blob(pinned.artifact_id, file.sha256))
			if (bytes === null) {
				return yield* gone
			}
			const markdown = skillMarkdown(bytes)
			if (markdown === undefined) {
				return invalid(`its ${SKILL_FILE} is not UTF-8 text`)
			}
			return yield* skills.read(markdown)
		},
		Effect.catchTag("ArtifactBytesMissing", () => reject(500, "Failed to load artifact files.")),
	)

	return { artifactVersion, inspectSkill }
})
