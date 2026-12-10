import { AddArtifactVersion } from "@checkfu/domain/Artifact/AddArtifactVersion.command"
import { Artifact } from "@checkfu/domain/Artifact/Artifact.aggregate"
import { ArtifactId } from "@checkfu/domain/Artifact/Artifact.id"
import type { WorkflowResourceResult } from "@checkfu/domain/Automation/WorkflowResources.external"
import type { AutomationResourceNode, WorkspaceId } from "@checkfu/sdk/Schemas"
import { ArtifactPath, MAX_AUTOMATION_STORED_OUTPUT_BYTES } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { buildArtifactVersion } from "../Artifacts/ArtifactFiles.ts"
import { ArtifactStore } from "../Artifacts/ArtifactStore.ts"
import { ArtifactManifestAt } from "../Artifacts/ResolveArtifactVersion.ts"
import { artifactWrites } from "../Http/ArtifactsHandlers.ts"
import { workflowText } from "./WorkflowFiles.ts"
import { refuseWorkflowResource } from "./WorkflowResourceAccess.ts"

const invalid = refuseWorkflowResource(
	"workflow_artifact_files_invalid",
	"Choose valid Artifact paths and file contents.",
)
const unavailable = refuseWorkflowResource(
	"workflow_artifact_unavailable",
	"The Artifact could not be read or saved.",
)
const oversized = refuseWorkflowResource(
	"workflow_artifact_too_large",
	"The Artifact file exceeds the 256 KiB workflow limit.",
)
const missing: WorkflowResourceResult = { exit: "missing", output: null }
const conflict: WorkflowResourceResult = { exit: "conflict", output: null }
const utf8 = new TextEncoder()

type ArtifactStep = Extract<AutomationResourceNode, { readonly type: "artifact" }>

const checkPath = (path: string) =>
	Schema.is(ArtifactPath)(path) ? Effect.void : Effect.fail(invalid)

const buildWorkflowArtifact = (
	digest: Digest.Digest["Service"],
	files: Extract<ArtifactStep, { readonly action: "save" }>["files"],
) => buildArtifactVersion(digest, files).pipe(Effect.mapError(() => invalid))

export const checkWorkflowArtifact = (digest: Digest.Digest["Service"], node: ArtifactStep) =>
	node.action === "read"
		? checkPath(node.path)
		: buildWorkflowArtifact(digest, node.files).pipe(Effect.asVoid)

export const makeWorkflowArtifacts = Effect.gen(function* () {
	const artifacts = yield* Artifact
	const store = yield* ArtifactStore
	const manifestAt = yield* ArtifactManifestAt
	const { capabilitiesOf, stage } = yield* artifactWrites
	const digest = yield* Digest.Digest
	return Effect.fnUntraced(function* (
		workspace: WorkspaceId,
		run: string,
		step: string,
		node: ArtifactStep,
	): Effect.fn.Return<WorkflowResourceResult, typeof unavailable, never> {
		const id = ArtifactId.make(node.artifact_id)
		const artifact = yield* artifacts.get(id)
		if (artifact.workspace_id !== workspace || artifact.status !== "active") {
			return yield* Effect.fail(unavailable)
		}
		if (node.action === "read") {
			yield* checkPath(node.path)
			const version = node.version ?? artifact.version
			const hash = yield* manifestAt(id, artifact, version).pipe(Effect.mapError(() => unavailable))
			if (hash === null) {
				return missing
			}
			const manifest = yield* store.getManifest(id, hash).pipe(Effect.mapError(() => unavailable))
			if (manifest === null) {
				return yield* Effect.fail(unavailable)
			}
			const entry = manifest.files.find(({ path }) => node.path === path)
			if (entry === undefined) {
				return missing
			}
			if (entry.size > MAX_AUTOMATION_STORED_OUTPUT_BYTES) {
				return yield* Effect.fail(oversized)
			}
			const bytes = yield* store.getBlob(id, entry.sha256).pipe(Effect.mapError(() => unavailable))
			if (bytes === null) {
				return yield* Effect.fail(unavailable)
			}
			const content = yield* workflowText(bytes).pipe(
				Effect.mapError(() =>
					refuseWorkflowResource(
						"workflow_artifact_not_text",
						"The Artifact file must contain UTF-8 text.",
					),
				),
			)
			return { exit: "out", output: { version, content } }
		}
		const request = yield* digest.digestHex(
			Digest.sha256,
			utf8.encode(JSON.stringify([workspace, run, step])),
		)
		if (artifact.version !== node.expected_version) {
			return artifact.version === node.expected_version + 1 && artifact.version_request === request
				? { exit: "out", output: { version: artifact.version } }
				: conflict
		}
		const built = yield* buildWorkflowArtifact(digest, node.files)
		const capabilities = yield* capabilitiesOf(id, built, new Map()).pipe(
			Effect.mapError(() => invalid),
		)
		yield* stage(id, built, null).pipe(Effect.mapError(() => unavailable))
		return yield* artifacts
			.send(
				new AddArtifactVersion({
					artifact_id: id,
					expected_version: node.expected_version,
					manifest: built.manifest_hash,
					file_count: built.file_count,
					total_bytes: built.total_bytes,
					capabilities,
					made_from: "",
					request,
				}),
			)
			.pipe(
				Effect.map(({ reply: { version } }): WorkflowResourceResult => ({
					exit: "out",
					output: { version },
				})),
				Effect.catchTag("ArtifactVersionConflict", () => Effect.succeed(conflict)),
				Effect.mapError(() => unavailable),
			)
	})
})
