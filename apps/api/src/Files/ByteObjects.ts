import type { FileStoreError } from "./FileStore.ts"
import type { ArtifactStoreError } from "../Artifacts/ArtifactStore.ts"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import { placedStub, placement } from "../Placement.ts"
import type { ByteKind } from "../Tenant/TenantResourceStore.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import type { FileObjectsShape } from "./FileObjects.do.ts"
import type { ArtifactObjectsShape } from "../Artifacts/ArtifactObjects.do.ts"

export class FileObjects extends Cloudflare.DurableObject<FileObjects, FileObjectsShape>()(
	"FileObjects",
) {}

export class ArtifactObjects extends Cloudflare.DurableObject<
	ArtifactObjects,
	ArtifactObjectsShape
>()("ArtifactObjects") {}

export const bindBytePurge = (
	fileObjects: Cloudflare.DurableObject<FileObjectsShape>,
	artifactObjects: Cloudflare.DurableObject<ArtifactObjectsShape>,
) =>
	Effect.gen(function* () {
		const placed = yield* placement
		const files = placedStub(fileObjects, placed)
		const artifacts = placedStub(artifactObjects, placed)
		const runtime = yield* Cloudflare.Worker
		const run = Effect.runPromiseWith(yield* Effect.context<never>())
		return (kind: ByteKind, id: string) => {
			const purge: Effect.Effect<void, FileStoreError | ArtifactStoreError, RuntimeContext> =
				kind === "file" ? files(id).purge(id) : artifacts(id).purge(id)
			return run(
				purge.pipe(Effect.provideService(RuntimeContext, runtime), Effect.timeout("15 seconds")),
			)
		}
	})
