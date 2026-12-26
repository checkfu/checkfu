import * as Cloudflare from "@alchemy.run/cloudflare"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { ApiWorker } from "../../src/Api.ts"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import {
	isObjectUpdating,
	orDieObjectUpdating,
	placement,
	placedStub,
} from "../../src/Placement.ts"
import { SessionDO } from "../../src/Session/SessionDoDef.ts"
import { TenantDO } from "../../src/Tenant/TenantWorkerDef.ts"
import { TenantWorker } from "../../src/Tenant/TenantWorker.ts"
import type { WorkerFixture } from "./WorkerFixture.ts"

export class MixedProbe extends Cloudflare.Worker<MixedProbe, WorkerFixture>()("MixedProbe") {}

export default MixedProbe.make(
	{
		main: import.meta.url,
		workersDev: false,
		compatibility: { date: COMPATIBILITY_DATE },
	},
	Effect.gen(function* () {
		const token = yield* Config.String("CHECKFU_API_KEY")
		const where = yield* Effect.orDie(placement)
		const sessions = placedStub(yield* SessionDO.from(Cloudflare.Worker.ref(ApiWorker)), where)
		const tenants = placedStub(yield* TenantDO.from(Cloudflare.Worker.ref(TenantWorker)), where)
		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				if (request.headers["authorization"] !== `Bearer ${token}`) {
					return HttpServerResponse.empty({ status: 401 })
				}
				const { pathname, searchParams } = new URL(request.url, "http://fixture.test")
				const id = searchParams.get("session")
				if (!id || request.method !== "POST") {
					return HttpServerResponse.empty({ status: 400 })
				}
				const session = sessions(id)
				const tenant = tenants(DEFAULT_WORKSPACE_ID)
				const request_id = "req_mixed_" + id
				if (pathname === "/admit") {
					const state = yield* session.getState()
					const admitted = yield* session.admitModelRequest({
						request_id,
						turn: state.turn,
						provider: "openai",
						model: "openai/gpt-4o-mini",
					})
					return HttpServerResponse.jsonUnsafe({
						request_id,
						admitted: "allowed" in admitted && admitted.allowed,
						turn: state.turn,
					})
				}
				if (pathname === "/updating") {
					// The newer caller knows a method absent on the deployed peer.
					const newer = tenant as typeof tenant & {
						readonly recordUsageSettlementNext: (id: string) => Effect.Effect<void>
					}
					const updating = yield* orDieObjectUpdating(
						newer.recordUsageSettlementNext(request_id),
					).pipe(
						Effect.as(false),
						Effect.catchDefect((defect) =>
							isObjectUpdating(defect) ? Effect.succeed(true) : Effect.die(defect),
						),
					)
					return HttpServerResponse.jsonUnsafe({ request_id, updating })
				}
				if (pathname === "/settle") {
					yield* session.settleModelRequest({
						request_id,
						status: "settled",
						input_tokens: 12,
						output_tokens: 3,
						total_tokens: 15,
						cost_micro_usd: 17,
						priced: true,
					})
				}
				const pending = yield* session.pendingOutboxCount()
				const ledger = yield* tenant.listUsageLedgerRows({ workspace_id: DEFAULT_WORKSPACE_ID })
				const entries = ledger.entries.filter((entry) => entry.id === request_id)
				return HttpServerResponse.jsonUnsafe({ request_id, pending, entries })
			}),
		}
	}),
)
