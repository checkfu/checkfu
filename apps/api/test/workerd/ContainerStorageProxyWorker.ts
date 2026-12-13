import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { ArtifactBucket } from "../../src/Artifacts/ArtifactStore.ts"
import { TRACE_SAMPLING_RATE } from "../../src/Compatibility.ts"
import { ConnectionLive } from "../../src/Connection/Connection.do.ts"
import { CustodyCipherLive, vaultEncryptionEnv } from "../../src/Connection/CustodyCipherLive.ts"
import { SessionHostWorker } from "../../src/Harness/SessionHost.ts"
import {
	SESSION_HOST_WORKER_PROPS,
	sessionHostRoutes,
} from "../../src/Harness/SessionHostWorker.ts"
import { piHarnessAiBindingProps } from "../../src/Pi/PiModels.ts"
import { PiSessionLive } from "../../src/Pi/PiSession.do.ts"
import { placedStub, placement } from "../../src/Placement.ts"
import { RepoLineageDO } from "../../src/Repo/RepoLineage.do.ts"
import { RepoWorker } from "../../src/Repo/RepoWorkerDef.ts"
import { sandboxEgress } from "../../src/Sandbox/CloudflareSandboxes.do.ts"
import { SandboxError, Sandboxes } from "../../src/Sandbox/Sandboxes.ts"
import { SelfHostedSandboxesLive } from "../../src/SelfHosted/SelfHostedSandboxes.ts"
import { WORKSPACE_STORAGE_ORIGIN } from "../../src/Workspace/MachineEgress.ts"
import { SessionWorkspace, SessionWorkspaceLive } from "../../src/Workspace/SessionWorkspace.do.ts"
import { machineToken } from "./ContainerStorageProxyToken.ts"

const SeedLineageSchema = Schema.Struct({
	tenantId: Schema.String,
	lineageId: Schema.String,
	refName: Schema.String,
	writes: Schema.Array(
		Schema.Struct({
			path: Schema.String,
			text: Schema.String,
		}),
	),
})

const ForkRefSchema = Schema.Struct({
	lineageId: Schema.String,
	sourceCommitId: Schema.String,
	newRefName: Schema.String,
	writes: Schema.Array(
		Schema.Struct({
			path: Schema.String,
			text: Schema.String,
		}),
	),
})

const ConfigureStorageSchema = Schema.Struct({
	sessionId: Schema.String,
	tenantId: Schema.String,
	lineageId: Schema.String,
	refName: Schema.String,
	seedKey: Schema.optionalKey(Schema.String),
})

const decodeSeedLineage = Schema.decodeUnknownSync(Schema.fromJsonString(SeedLineageSchema))
const decodeForkRef = Schema.decodeUnknownSync(Schema.fromJsonString(ForkRefSchema))
const decodeConfigureStorage = Schema.decodeUnknownSync(
	Schema.fromJsonString(ConfigureStorageSchema),
)

const NoopSandboxes = Layer.succeed(Sandboxes, {
	open: () =>
		Effect.fail(
			new SandboxError({ message: "Containers are disabled in ContainerStorageProxyFixture." }),
		),
	remove: () => Effect.void,
})

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const containerStorageProxyImplementation = Effect.gen(function* () {
	const routes = yield* sessionHostRoutes()
	const where = yield* placement
	const workspace = placedStub(yield* SessionWorkspace, where)
	const repo = placedStub(yield* RepoLineageDO.from(Cloudflare.Worker.ref(RepoWorker)), where)
	const bucket = yield* Cloudflare.R2.ReadWriteBucket(yield* Effect.orDie(ArtifactBucket))
	const ctx = yield* Cloudflare.WorkerExecutionContext
	const egressHandler = yield* sandboxEgress((sessionId, request) =>
		Effect.orDie(workspace(sessionId).fetch(request)),
	)

	const fetch = Effect.gen(function* () {
		const { sandbox } = yield* ctx.props
		if (typeof sandbox === "string") {
			return yield* egressHandler
		}

		const request = yield* HttpServerRequest.toWeb(yield* HttpServerRequest.HttpServerRequest)
		const url = new URL(request.url)

		if (request.method === "GET" && url.pathname === "/health") {
			return HttpServerResponse.text("ok", { status: 200 })
		}

		if (request.method === "POST" && url.pathname === "/admin/seed-lineage") {
			const input = decodeSeedLineage(yield* Effect.promise(() => request.text()))
			const stub = repo(input.lineageId)
			yield* Effect.orDie(stub.init(input.tenantId, input.lineageId))
			const committed = yield* Effect.orDie(
				stub.applyFileChanges({
					refName: input.refName,
					author: "test-seed",
					message: "seed lineage",
					writes: input.writes.map((w) => ({ path: w.path, bytes: encoder.encode(w.text) })),
				}),
			)
			yield* Effect.orDie(stub.flushOutbox())
			const entries = yield* Effect.orDie(stub.entriesOfRef(input.refName))
			return HttpServerResponse.jsonUnsafe({
				commitId: committed.commit.commitId,
				entries,
			})
		}

		if (request.method === "POST" && url.pathname === "/admin/fork-ref") {
			const input = decodeForkRef(yield* Effect.promise(() => request.text()))
			const stub = repo(input.lineageId)
			yield* Effect.orDie(
				stub.forkRef({
					sourceCommitId: input.sourceCommitId,
					newRefName: input.newRefName,
				}),
			)
			const committed = yield* Effect.orDie(
				stub.applyFileChanges({
					refName: input.newRefName,
					author: "test-fork",
					message: "fork writes",
					writes: input.writes.map((w) => ({ path: w.path, bytes: encoder.encode(w.text) })),
				}),
			)
			yield* Effect.orDie(stub.flushOutbox())
			const entries = yield* Effect.orDie(stub.entriesOfRef(input.newRefName))
			return HttpServerResponse.jsonUnsafe({
				commitId: committed.commit.commitId,
				entries,
			})
		}

		if (request.method === "GET" && url.pathname === "/admin/entries") {
			const lineageId = url.searchParams.get("lineageId") ?? ""
			const refName = url.searchParams.get("ref") ?? "refs/heads/main"
			const stub = repo(lineageId)
			const entries = yield* Effect.orDie(stub.entriesOfRef(refName))
			const files: Record<string, string> = {}
			for (const entry of entries) {
				const bytes = yield* Effect.orDie(stub.getBlob(entry.sha256))
				if (bytes !== null) {
					files[entry.path] = decoder.decode(bytes)
				}
			}
			return HttpServerResponse.jsonUnsafe({ entries, files })
		}

		if (request.method === "POST" && url.pathname === "/admin/configure-storage") {
			const input = decodeConfigureStorage(yield* Effect.promise(() => request.text()))
			yield* Effect.orDie(
				workspace(input.sessionId).configureStorage({
					tenantId: input.tenantId,
					lineageId: input.lineageId,
					refName: input.refName,
					...(input.seedKey === undefined ? {} : { seedKey: input.seedKey }),
				}),
			)
			return HttpServerResponse.jsonUnsafe({ ok: true })
		}

		if (url.pathname.startsWith("/admin/r2/")) {
			const key = decodeURIComponent(url.pathname.slice("/admin/r2/".length))
			if (request.method === "PUT") {
				const bytes = new Uint8Array(yield* Effect.promise(() => request.arrayBuffer()))
				yield* Effect.orDie(bucket.put(key, bytes))
				return HttpServerResponse.jsonUnsafe({ ok: true, key, bytes: bytes.byteLength })
			}
			if (request.method === "GET") {
				const obj = yield* Effect.orDie(bucket.get(key))
				if (obj === null) {
					return HttpServerResponse.empty({ status: 404 })
				}
				const bytes = yield* Effect.orDie(obj.bytes())
				return HttpServerResponse.uint8Array(bytes, {
					status: 200,
					contentType: "application/octet-stream",
				})
			}
		}

		if (url.pathname.startsWith("/egress/")) {
			const rest = url.pathname.slice("/egress/".length)
			const slash = rest.indexOf("/")
			const sessionId = slash === -1 ? rest : rest.slice(0, slash)
			const targetPath = slash === -1 ? "/" : rest.slice(slash)
			if (sessionId === "") {
				return HttpServerResponse.empty({ status: 400 })
			}
			const entrypoint = ctx.exports.default
			if (entrypoint === undefined) {
				return yield* Effect.die(
					new Error("ContainerStorageProxyWorker has no default loopback entrypoint."),
				)
			}
			const egress = yield* Effect.orDie(
				entrypoint({ props: { sandbox: sessionId, token: machineToken(sessionId) } }),
			)
			const forwardedHeaders = new Headers(request.headers)
			forwardedHeaders.delete("host")
			const hasBody = request.method !== "GET" && request.method !== "HEAD"
			const bodyBytes = hasBody
				? new Uint8Array(yield* Effect.promise(() => request.arrayBuffer()))
				: undefined
			const forwarded = new Request(`${WORKSPACE_STORAGE_ORIGIN}${targetPath}${url.search}`, {
				method: request.method,
				headers: forwardedHeaders,
				...(bodyBytes === undefined ? {} : { body: bodyBytes }),
			})
			return yield* Effect.orDie(egress.fetch(HttpServerRequest.fromWeb(forwarded)))
		}

		return HttpServerResponse.empty({ status: 404 })
	}).pipe(Effect.orDie)

	return {
		...routes,
		fetch,
	}
}).pipe(
	Effect.provide(
		Layer.mergeAll(
			Layer.provideMerge(
				PiSessionLive,
				Layer.provide(SessionWorkspaceLive, [NoopSandboxes, SelfHostedSandboxesLive]),
			),
			Cloudflare.R2.ReadWriteBucketBinding,
			Cloudflare.Telemetry({ headSamplingRate: TRACE_SAMPLING_RATE }),
		).pipe(Layer.provideMerge(ConnectionLive), Layer.provide(CustodyCipherLive)),
	),
)

export default SessionHostWorker.make(
	Effect.gen(function* () {
		const aiProps = yield* piHarnessAiBindingProps
		return {
			...SESSION_HOST_WORKER_PROPS,
			main: import.meta.url,
			dev: { port: 1394 },
			...aiProps,
			env: {
				...aiProps.env,
				...(yield* vaultEncryptionEnv),
			},
		}
	}),
	containerStorageProxyImplementation,
)
