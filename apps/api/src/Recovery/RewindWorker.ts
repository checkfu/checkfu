import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as Mac from "effect/crypto/Mac"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { ApiWorker } from "../Api.ts"
import { COMPATIBILITY_DATE } from "../Compatibility.ts"
import { ArtifactObjects } from "../Artifacts/ArtifactObjects.do.ts"
import { Connection } from "../Connection/Connection.do.ts"
import { FileObjects } from "../Files/FileObjects.do.ts"
import { SessionHostWorker } from "../Harness/SessionHost.ts"
import { PiSession } from "../Pi/PiSession.do.ts"
import { placedIdOfName, placedStubByIdOrName, placement } from "../Placement.ts"
import { RepoLineageDO } from "../Repo/RepoLineage.do.ts"
import { RepoWorker } from "../Repo/RepoWorkerDef.ts"
import { optionalSecret } from "../Secrets.ts"
import { SessionDO } from "../Session/SessionDoDef.ts"
import { TenantDO } from "../Tenant/Tenant.do.ts"
import { TenantWorker } from "../Tenant/TenantWorkerDef.ts"
import { AutomationDO } from "../Workflow/Automation.do.ts"
import { AutomationRunDO } from "../Workflow/AutomationRun.do.ts"
import { WorkflowOutputObjects } from "../Workflow/WorkflowOutputObjects.do.ts"
import { SessionWorkspace } from "../Workspace/SessionWorkspace.do.ts"
import { RewindRequest, answerRewind } from "./RewindCall.ts"
import { RewindWorker } from "./RewindWorkerDef.ts"

export { RewindWorker }

export const REWIND_WORKER_PROPS = {
	main: import.meta.url,
	workersDev: true,
	compatibility: { date: COMPATIBILITY_DATE, flags: ["global_fetch_strictly_public"] },
	observability: { enabled: true, issues: { enabled: true } },
} satisfies Cloudflare.WorkerProps

const utf8 = new TextEncoder()

const text = (status: number, body: string) => HttpServerResponse.text(body, { status })

/**
 * Answers `POST /` with the root key as a bearer, and a `RewindRequest` (read where a list of
 * objects stand, or set a list back), for objects of every class in the deployment.
 */
export const rewindWorkerImplementation = Effect.gen(function* () {
	const where = yield* placement
	const apiWorker = Cloudflare.Worker.ref(ApiWorker)
	const hostWorker = Cloudflare.Worker.ref(SessionHostWorker)
	const piSessions = yield* PiSession.from(hostWorker)
	const workspaces = yield* SessionWorkspace.from(hostWorker)
	const objects = {
		TenantDO: placedStubByIdOrName(
			yield* TenantDO.from(Cloudflare.Worker.ref(TenantWorker)),
			where,
		),
		RepoLineageDO: placedStubByIdOrName(
			yield* RepoLineageDO.from(Cloudflare.Worker.ref(RepoWorker)),
			where,
		),
		SessionDO: placedStubByIdOrName(yield* SessionDO.from(apiWorker), where),
		ArtifactObjects: placedStubByIdOrName(yield* ArtifactObjects.from(apiWorker), where),
		FileObjects: placedStubByIdOrName(yield* FileObjects.from(apiWorker), where),
		WorkflowOutputObjects: placedStubByIdOrName(
			yield* WorkflowOutputObjects.from(apiWorker),
			where,
		),
		AutomationDO: placedStubByIdOrName(yield* AutomationDO.from(apiWorker), where),
		AutomationRunDO: placedStubByIdOrName(yield* AutomationRunDO.from(apiWorker), where),
		PiSession: placedStubByIdOrName(piSessions, where),
		SessionWorkspace: placedStubByIdOrName(workspaces, where),
		Connection: placedStubByIdOrName(yield* Connection.from(hostWorker), where),
	}
	// the classes that read their name from their id: the deployer gives their names
	const named = {
		PiSession: placedIdOfName(piSessions, where),
		SessionWorkspace: placedIdOfName(workspaces, where),
	}
	const mac = yield* Mac.Mac
	const secret = yield* optionalSecret("CHECKFU_API_KEY").pipe(Effect.orDie)
	const key = yield* mac.generateKey(Mac.hmacSha256)
	const tag = secret === null ? null : yield* mac.sign(key, utf8.encode(Redacted.value(secret)))
	return {
		fetch: Effect.gen(function* () {
			const request = yield* HttpServerRequest.HttpServerRequest
			if (request.method !== "POST") {
				return text(405, "POST only")
			}
			const presented = (request.headers["authorization"] ?? "").replace(/^Bearer /i, "")
			const isRoot =
				tag !== null &&
				presented.length > 0 &&
				(yield* mac.verify(key, tag, utf8.encode(presented)))
			if (!isRoot) {
				return text(401, "Only the deployment's root API key can take it back.")
			}
			const body = yield* request.json
			const ask = yield* Schema.decodeUnknownEffect(RewindRequest)(body).pipe(Effect.option)
			if (ask._tag === "None") {
				return text(400, "That is not a rewind request.")
			}
			return yield* HttpServerResponse.json(yield* answerRewind(objects, named)(ask.value))
		}).pipe(Effect.orDie),
	}
}).pipe(Effect.orDie, Effect.provide(Mac.layerWebCrypto))

export default RewindWorker.make(REWIND_WORKER_PROPS, rewindWorkerImplementation)
