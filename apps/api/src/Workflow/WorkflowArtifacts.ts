import { ArtifactId } from "@checkfu/domain/Artifact"
import type { WorkflowResourceResult } from "@checkfu/domain/Automation"
import type { AutomationResourceNode, WorkspaceId } from "@checkfu/sdk/Schemas"
import {
	ARTIFACT_DECLARATION_FILE,
	ArtifactPath,
	MAX_ARTIFACT_DECLARATION_BYTES,
	MAX_AUTOMATION_STORED_OUTPUT_BYTES,
} from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { buildArtifactVersion, readDeclaration } from "../Artifacts/ArtifactFiles.ts"
import type { BuiltArtifactVersion } from "../Artifacts/ArtifactFiles.ts"
import { ArtifactStore } from "../Artifacts/ArtifactStore.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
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

const capabilitiesOfBuilt = (built: BuiltArtifactVersion) => {
	const declared = built.manifest.files.find((file) => file.path === ARTIFACT_DECLARATION_FILE)
	if (declared === undefined) {
		return Effect.succeed("")
	}
	if (declared.size > MAX_ARTIFACT_DECLARATION_BYTES) {
		return Effect.fail(invalid)
	}
	const bytes =
		built.blobs.find((blob) => blob.sha256 === declared.sha256)?.bytes ??
		(declared.size === 0 ? new Uint8Array() : undefined)
	if (bytes === undefined) {
		return Effect.fail(invalid)
	}
	const parsed = readDeclaration(bytes)
	return Result.isFailure(parsed) ? Effect.fail(invalid) : Effect.succeed(parsed.success)
}

export const checkWorkflowArtifact = (digest: Digest.Digest["Service"], node: ArtifactStep) =>
	node.action === "read"
		? checkPath(node.path)
		: buildWorkflowArtifact(digest, node.files).pipe(Effect.asVoid)

export const makeWorkflowArtifacts = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const store = yield* ArtifactStore
	const digest = yield* Digest.Digest
	return Effect.fnUntraced(function* (
		workspace: WorkspaceId,
		run: string,
		step: string,
		node: ArtifactStep,
	): Effect.fn.Return<WorkflowResourceResult, typeof unavailable, never> {
		const id = ArtifactId.make(node.artifact_id)
		const tenant = tenants.forTenant(workspace)
		const artifact = yield* tenant.getArtifactV2(id)
		if (artifact === null || artifact.workspace_id !== workspace || artifact.status !== "active") {
			return yield* Effect.fail(unavailable)
		}
		if (node.action === "read") {
			yield* checkPath(node.path)
			const version = node.version ?? artifact.version
			if (version < 1 || version > artifact.version) {
				return missing
			}
			const hash =
				version === artifact.version
					? artifact.manifest
					: ((yield* tenant.getArtifactVersionV2(id, version))?.manifest ?? null)
			if (hash === null || hash === "") {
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
		const capabilities = yield* capabilitiesOfBuilt(built)
		yield* store.stage(id, built, null).pipe(Effect.mapError(() => unavailable))
		const added = yield* tenant.addArtifactVersionV2({
			id,
			expected_version: node.expected_version,
			manifest: built.manifest_hash,
			capabilities,
			made_from: "",
			version_request: request,
			file_count: built.file_count,
			total_bytes: built.total_bytes,
		})
		if (added.status === "version_conflict") {
			return conflict
		}
		if (added.status !== "ok") {
			return yield* Effect.fail(unavailable)
		}
		return {
			exit: "out",
			output: { version: added.artifact.version },
		}
	})
})
