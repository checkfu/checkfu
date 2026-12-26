import * as Cloudflare from "@alchemy.run/cloudflare"
import { emptyTokenCounts } from "@checkfu/pi/usage"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { PlacedObjectHost } from "../../src/PlacedDurableObjects.ts"
import { placedStub, placement } from "../../src/Placement.ts"
import { RepoClientLocalLive } from "../../src/Repo/RepoClient.ts"
import { RepoLineageDOLive } from "../../src/Repo/RepoLineage.do.ts"
import { RepoLineageDO } from "../../src/Repo/RepoWorkerDef.ts"
import { automationDrivers } from "../../src/RuntimeDrivers.ts"
import { ResourceEventsNoop } from "../../src/ResourceEvents.ts"
import { SessionDO, SessionDOLive } from "../../src/Session/Session.do.ts"
import { SessionClient, SessionClientLive } from "../../src/Session/SessionClient.ts"
import { SessionRecoveryTickMs } from "../../src/Session/SessionState.ts"
import { TenantDOLive } from "../../src/Tenant/Tenant.do.ts"
import { TenantClient, TenantClientLocalLive } from "../../src/Tenant/TenantClient.ts"
import { TenantDO } from "../../src/Tenant/TenantWorkerDef.ts"
import { AutomationDOLive } from "../../src/Workflow/Automation.do.ts"
import { AutomationClient, AutomationClientLive } from "../../src/Workflow/AutomationClient.ts"
import { AutomationRunDOLive } from "../../src/Workflow/AutomationRun.do.ts"
import { TEST_MODEL } from "./TestModel.ts"
import type { WorkerFixture } from "./WorkerFixture.ts"

export interface HeldSpend {
	readonly standing: string
	readonly spent: number | undefined
}

/** What each object holds of the cost of one session's request. */
export interface SpendState {
	readonly session: number
	readonly run: HeldSpend
	readonly above: HeldSpend
	readonly workspace: ReadonlyArray<number>
}

/** Worker with real session, run and workspace objects, whose reports to a run pass a gate of the test. */
export class RunSpendReportWorker extends Cloudflare.Worker<RunSpendReportWorker, WorkerFixture>()(
	"RunSpendReportWorker",
) {}

const TenantLocalRuntimeLive = TenantClientLocalLive.pipe(
	Layer.provideMerge(TenantDOLive.pipe(Layer.provide(PlacedObjectHost))),
)
const RepoLocalRuntimeLive = RepoClientLocalLive.pipe(
	Layer.provideMerge(
		RepoLineageDOLive.pipe(
			Layer.provide(Cloudflare.R2.ReadWriteBucketBinding),
			Layer.provide(PlacedObjectHost),
		),
	),
)

// The runs wait on an approval, so nothing here is ever driven.
const AutomationObjectsLive = Layer.mergeAll(AutomationDOLive, AutomationRunDOLive).pipe(
	Layer.provide([automationDrivers(Effect.never), TenantLocalRuntimeLive, PlacedObjectHost]),
)

const ask = (url: string) => fetch(url, { method: "POST" })

/** The gate answers when the test lets a report pass, and never when the test holds it. */
const passGate = (place: "before" | "after", runId: string) =>
	Effect.flatMap(Config.String("OAUTH_PROVIDER_URL").pipe(Effect.orDie), (gate) =>
		Effect.promise(() => ask(`${gate}/${place}/${runId}`)),
	)

const GatedAutomationsLive = Layer.effect(
	AutomationClient,
	Effect.map(AutomationClient, (automations) => ({
		...automations,
		forRun: (runId: string) => {
			const run = automations.forRun(runId)
			return {
				...run,
				reportBudgetSpend: (report?: Parameters<typeof run.reportBudgetSpend>[0]) =>
					report === undefined || report.spent_micro_usd === 0
						? run.reportBudgetSpend(report)
						: passGate("before", runId).pipe(
								Effect.andThen(run.reportBudgetSpend(report)),
								Effect.tap(() => passGate("after", runId)),
							),
			}
		},
	})),
).pipe(Layer.provide(AutomationClientLive), Layer.provide(AutomationObjectsLive))

// No recovery tick ends the running turn while the test looks at it.
const QuietRecovery = Layer.succeed(SessionRecoveryTickMs, 3_600_000)

const SessionLocalRuntimeLive = SessionClientLive.pipe(
	Layer.provideMerge(
		SessionDOLive.pipe(
			Layer.provide(QuietRecovery),
			Layer.provide(TenantLocalRuntimeLive),
			Layer.provide(RepoLocalRuntimeLive),
			Layer.provide([GatedAutomationsLive, ResourceEventsNoop]),
			Layer.provide(Cloudflare.R2.ReadWriteBucketBinding),
			Layer.provide(PlacedObjectHost),
		),
	),
)

export default RunSpendReportWorker.make(
	Effect.map(Config.String("OAUTH_PROVIDER_URL"), (gate) => ({
		main: import.meta.url,
		workersDev: false,
		compatibility: { date: COMPATIBILITY_DATE },
		env: { OAUTH_PROVIDER_URL: gate },
	})),
	Effect.gen(function* () {
		yield* TenantDO
		yield* RepoLineageDO
		const tenants = yield* TenantClient
		const sessions = yield* SessionClient
		const automations = yield* AutomationClient
		// The harness settles a request on the session's own object, which no client offers.
		const harnessCall = placedStub(yield* SessionDO, yield* placement)

		// A run reports its total to the run above it, which is how the total is read here.
		const heldBy = (runId: string) =>
			Effect.map(
				automations.forRun(runId).reportBudgetSpend(),
				({ standing, above }): HeldSpend => ({
					standing,
					spent: above?.report.spent_micro_usd,
				}),
			)

		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				const url = new URL(request.url, "http://fixture.test")
				if (url.pathname === "/health") {
					return HttpServerResponse.text("ok")
				}
				const name = url.searchParams.get("name") ?? ""
				const cost = Number(url.searchParams.get("cost"))
				const session_id = `sesn_${name}`
				const request_id = `req_${name}`

				// A session at work on its first request, for a run with a budget below another such run.
				if (url.pathname === "/start") {
					for (const [runId, parent_budget_run_id] of [
						[`arun_${name}_above`, "arun_top"],
						[`arun_${name}`, `arun_${name}_above`],
					] as const) {
						const run = automations.forRun(runId)
						yield* run.initRun({
							runId,
							automationId: "auto_reports",
							tenantId: DEFAULT_WORKSPACE_ID,
							triggerJson: JSON.stringify({ parent_budget_run_id }),
							graphJson: JSON.stringify({ run_budget_micro_usd: cost }),
						})
						yield* run.openWait({ waitId: "approval", nodeId: "approve", kind: "approval" })
					}
					const session = sessions.forSession(session_id)
					yield* session.init({
						sessionId: session_id,
						tenantId: DEFAULT_WORKSPACE_ID,
						agentId: "agnt_reports",
						agentVersion: 1,
						environmentId: "env_reports",
						harness: "pi",
						model: TEST_MODEL,
					})
					yield* session.patchDetails({
						system_context_json: JSON.stringify({ budget_run_id: `arun_${name}` }),
					})
					yield* session.applyAction({ type: "start_turn", runId: `run_${name}` })
					return HttpServerResponse.jsonUnsafe(
						yield* harnessCall(session_id).beginModelUsage({
							session_id,
							request_id,
							turn: 1,
							provider: "openai",
							model: TEST_MODEL,
							pricing_json: '{"type":"unknown","reason":"price_unavailable"}',
						}),
					)
				}

				if (url.pathname === "/settle") {
					return HttpServerResponse.jsonUnsafe(
						yield* harnessCall(session_id).settleModelUsage({
							session_id,
							request_id,
							...emptyTokenCounts,
							usage_known: true,
							cost: { type: "catalog_estimate", micro_usd: cost },
						}),
					)
				}

				if (url.pathname === "/state") {
					const { entries } = yield* tenants
						.forTenant(DEFAULT_WORKSPACE_ID)
						.listUsageLedgerRows({ workspace_id: DEFAULT_WORKSPACE_ID, session_id })
					const state: SpendState = {
						session:
							(yield* sessions.forSession(session_id).getSnapshot())?.state.spend.settledMicroUsd ??
							0,
						run: yield* heldBy(`arun_${name}`),
						above: yield* heldBy(`arun_${name}_above`),
						workspace: entries.map(({ cost_micro_usd }) => cost_micro_usd),
					}
					return HttpServerResponse.jsonUnsafe(state)
				}
				return HttpServerResponse.empty({ status: 404 })
			}),
		}
	}).pipe(
		Effect.provide([
			TenantLocalRuntimeLive,
			RepoLocalRuntimeLive,
			GatedAutomationsLive,
			SessionLocalRuntimeLive,
			Cloudflare.R2.ReadWriteBucketBinding,
		]),
	),
)
