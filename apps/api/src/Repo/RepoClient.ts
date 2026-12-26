import * as Cloudflare from "@alchemy.run/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { ArtifactBucket } from "../Artifacts/ArtifactBucket.ts"
import type { ByteRange } from "../Files/ByteRange.ts"
import { orDieObjectUpdating, placedStub, placement } from "../Placement.ts"
import type { RepoLineageShape } from "./RepoLineage.do.ts"
import { commitOutcome, lineageBlobKey, readTreeOf } from "./RepoStore.ts"
import { readTreeChanges } from "./TreeChunks.ts"
import type { RepoStore } from "./RepoStore.ts"
import { RepoLineageDO, RepoWorker } from "./RepoWorkerDef.ts"

/** RPC stub shape exposed by a `RepoLineageDO` instance. */
export type RepoStub = RepoLineageShape

/** Service interface resolving per-lineage `RepoLineageDO` RPC stubs. */
export interface RepoClientService {
	readonly forLineage: (lineageId: string) => RepoStub
}

/** Effect service tag for calling `RepoLineageDO` instances by lineage ID. */
export class RepoClient extends Context.Service<RepoClient, RepoClientService>()(
	"@checkfu/api/RepoClient",
) {}

/** R2 did not answer with a blob. The same read may work later. */
export class LineageBlobError extends Schema.TaggedError<
	LineageBlobError,
	{ readonly brand: unique symbol }
>()("LineageBlobError", { cause: Schema.Unknown }) {}

/** A blob over `MAX_CACHED_BLOB_BYTES`. Its reader first finds it in a tree it may read. */
export interface LineageBlob {
	readonly tenantId: string
	readonly lineageId: string
	readonly sha256: string
}

/** Reads large blobs from R2, where a `RepoLineageDO` keeps them, as the object can answer only with small ones. */
export class LineageBlobs extends Context.Service<
	LineageBlobs,
	{
		readonly read: (
			blob: LineageBlob,
			range: ByteRange | undefined,
		) => Effect.Effect<Stream.Stream<Uint8Array, LineageBlobError> | null, LineageBlobError>
	}
>()("@checkfu/api/LineageBlobs") {}

/** Production `LineageBlobs` layer over the bucket `RepoLineageDO` writes to. */
export const LineageBlobsLive = Layer.effect(
	LineageBlobs,
	Effect.gen(function* () {
		const bucket = yield* Cloudflare.R2.ReadBucket(yield* ArtifactBucket)
		const runtime = yield* Cloudflare.Worker
		return {
			read: ({ tenantId, lineageId, sha256 }, range) =>
				bucket
					.get(
						lineageBlobKey(tenantId, lineageId, sha256),
						range === undefined ? undefined : { range },
					)
					.pipe(
						Effect.mapBoth({
							onSuccess: (object) =>
								object === null
									? null
									: object.body.pipe(Stream.mapError((cause) => new LineageBlobError({ cause }))),
							onFailure: (cause) => new LineageBlobError({ cause }),
						}),
						Effect.provideService(RuntimeContext, runtime),
					),
		}
	}),
)

const makeRepoClientLayer = <E, R>(
	resolveNamespace: Effect.Effect<Effect.Success<typeof RepoLineageDO>, E, R>,
) =>
	Layer.effect(
		RepoClient,
		Effect.gen(function* () {
			const namespace = yield* resolveNamespace
			const where = yield* Effect.orDie(placement)
			const runtime = yield* Cloudflare.Worker
			const stubs = placedStub(namespace, where)
			const run = <A, E2>(effect: Effect.Effect<A, E2, RuntimeContext>): Effect.Effect<A> =>
				orDieObjectUpdating(Effect.provideService(effect, RuntimeContext, runtime))

			const forLineage = (lineageId: string): RepoStub => {
				const call = <A, E2>(
					fn: (stub: ReturnType<typeof stubs>) => Effect.Effect<A, E2, RuntimeContext>,
				): Effect.Effect<A> => Effect.suspend(() => run(fn(stubs(lineageId))))
				return {
					init: (tenantId, id) => call((s) => s.init(tenantId, id)),
					putBlob: (bytes, expectedSha256) => call((s) => s.putBlob(bytes, expectedSha256)),
					uploadBlob: (refName, sha256, size, body) =>
						call((s) => s.uploadBlob(refName, sha256, size, body)),
					unsentBlobs: (refName, shas) => call((s) => s.unsentBlobs(refName, shas)),
					getBlob: (sha256) => call((s) => s.getBlob(sha256)),
					getRefBlob: (refName, sha256) => call((s) => s.getRefBlob(refName, sha256)),
					hasBlobs: (shas) => call((s) => s.hasBlobs(shas)),
					createTree: (entries) => call((s) => s.createTree(entries)),
					getTree: (treeId) => call((s) => s.getTree(treeId)),
					readTree: (treeId) =>
						Stream.unwrap(
							Effect.sync(() =>
								stubs(lineageId)
									.readTree(treeId)
									.pipe(Stream.provideService(RuntimeContext, runtime), Stream.orDie),
							),
						),
					getCommit: (commitId) => call((s) => s.getCommit(commitId)),
					getRef: (refName) => call((s) => s.getRef(refName)),
					listRefs: () => call((s) => s.listRefs()),
					commitRef: (input) => call((s) => s.commitRef(input)),
					commitChanges: (input, changes) => call((s) => s.commitChanges(input, changes)),
					forkRef: (input) => call((s) => s.forkRef(input)),
					deleteRef: (refName) => call((s) => s.deleteRef(refName)),
					listCommitHistory: (refName, limit, beforeCommitId) =>
						call((s) => s.listCommitHistory(refName, limit, beforeCommitId)),
					placeInMemoryHistory: (path, since, commitId) =>
						call((s) => s.placeInMemoryHistory(path, since, commitId)),
					entryAtRef: (refName, path, at) => call((s) => s.entryAtRef(refName, path, at)),
					listDirectoryAtRef: (input) => call((s) => s.listDirectoryAtRef(input)),
					entriesOfRef: (refName) => call((s) => s.entriesOfRef(refName)),
					readFileAtRef: (refName, path, at) => call((s) => s.readFileAtRef(refName, path, at)),
					applyFileChanges: (input) => call((s) => s.applyFileChanges(input)),
					restoreCommit: (input) => call((s) => s.restoreCommit(input)),
					mergeBounds: (refName, sourceRef) => call((s) => s.mergeBounds(refName, sourceRef)),
					mergeRef: (input) => call((s) => s.mergeRef(input)),
					diffCommits: (fromCommitId, toCommitId) =>
						call((s) => s.diffCommits(fromCommitId, toCommitId)),
					grepRef: (input) => call((s) => s.grepRef(input)),
					flushOutbox: () => call((s) => s.flushOutbox()),
					collectGarbage: () => call((s) => s.collectGarbage()),
					deleteRefsAndGc: (refs) => call((s) => s.deleteRefsAndGc(refs)),
				}
			}

			return { forLineage }
		}),
	)

/** Production `RepoClient` layer routing calls to `RepoLineageDO` on `RepoWorker`. */
export const RepoClientLive = makeRepoClientLayer(
	RepoLineageDO.from(Cloudflare.Worker.ref(RepoWorker)),
)

/** Local `RepoClient` layer binding directly to an in-worker `RepoLineageDO` namespace. */
export const RepoClientLocalLive = makeRepoClientLayer(RepoLineageDO)

/**
 * Wraps an in-process `(lineageId) => RepoStore` provider (e.g. `:memory:` SQLite or a
 * Durable Object's local SQLite in a fixture) as a `RepoClientService`.
 */
export const makeRepoClientFromStores = (
	getStore: (lineageId: string) => RepoStore,
): RepoClientService => ({
	forLineage: (lineageId) => {
		const s = () => getStore(lineageId)
		return {
			init: (tenantId, id) =>
				Effect.sync(() => {
					const meta = s().ensureLineage(tenantId, id)
					return { tenantId: meta.tenantId, lineageId: meta.lineageId }
				}),
			putBlob: (bytes, expectedSha256) => Effect.promise(() => s().putBlob(bytes, expectedSha256)),
			uploadBlob: (refName, sha256, size, body) =>
				Effect.promise(() => s().uploadBlob(refName, sha256, size, body)),
			unsentBlobs: (refName, shas) => Effect.sync(() => s().unsentBlobs(refName, shas)),
			getBlob: (sha256) => Effect.promise(async () => (await s().getBlob(sha256))?.bytes ?? null),
			getRefBlob: (refName, sha256) => Effect.promise(() => s().getRefBlob(refName, sha256)),
			hasBlobs: (shas) => Effect.sync(() => s().hasBlobs(shas)),
			createTree: (entries) => Effect.promise(() => s().createTree(entries)),
			getTree: (treeId) => Effect.sync(() => s().getTree(treeId)),
			readTree: (treeId) => readTreeOf(s(), treeId),
			getCommit: (commitId) => Effect.sync(() => s().getCommit(commitId)),
			getRef: (refName) => Effect.sync(() => s().getRef(refName)),
			listRefs: () => Effect.sync(() => s().listRefs()),
			commitRef: (input) => Effect.promise(() => commitOutcome(s().commitRef(input))),
			commitChanges: (input, changes) =>
				Effect.promise(() =>
					commitOutcome(
						s().commitChanges({ ...input, changes: readTreeChanges(changes, input.maxBytes) }),
					),
				),
			forkRef: (input) => Effect.sync(() => s().forkRef(input)),
			deleteRef: (refName) => Effect.sync(() => s().deleteRef(refName)),
			listCommitHistory: (refName, limit, beforeCommitId) =>
				Effect.sync(() => s().listCommitHistory(refName, limit, beforeCommitId)),
			placeInMemoryHistory: (path, since, commitId) =>
				Effect.sync(() => s().placeInMemoryHistory(path, since, commitId)),
			entryAtRef: (refName, path, at) => Effect.sync(() => s().entryAtRef(refName, path, at)),
			listDirectoryAtRef: (input) => Effect.sync(() => s().listDirectoryAtRef(input)),
			entriesOfRef: (refName) => Effect.sync(() => s().entriesOfRef(refName)),
			readFileAtRef: (refName, path, at) =>
				Effect.promise(() => s().readFileAtRef(refName, path, at)),
			applyFileChanges: (input) => Effect.promise(() => s().applyFileChanges(input)),
			restoreCommit: (input) => Effect.promise(() => s().restoreCommit(input)),
			mergeBounds: (refName, sourceRef) => Effect.sync(() => s().mergeBounds(refName, sourceRef)),
			mergeRef: (input) => Effect.promise(() => s().mergeRef(input)),
			diffCommits: (fromCommitId, toCommitId) =>
				Effect.sync(() => s().diffCommits(fromCommitId, toCommitId)),
			grepRef: (input) => Effect.promise(() => s().grepRef(input)),
			flushOutbox: () => Effect.promise(() => s().flushR2Outbox()),
			collectGarbage: () => Effect.promise(() => s().collectGarbage()),
			deleteRefsAndGc: (refs) => Effect.promise(() => s().deleteRefsAndGc(refs)),
		}
	},
})
