import * as Cloudflare from "@alchemy.run/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import { API_WORKER_PROPS } from "../../src/ApiWorker.ts"
import { ApiWorkerLive, apiWorkerEnvProps } from "../../src/ApiWorkerRuntime.ts"
import { API_WORKER_ID } from "../../src/Compatibility.ts"
import { makeApiHandler } from "../../src/Http/Router.ts"
import type { AutomationDO, AutomationObjectShape } from "../../src/Workflow/Automation.do.ts"
import { AutomationClient, AutomationClientLive } from "../../src/Workflow/AutomationClient.ts"
import type {
	AutomationRunDO,
	AutomationRunObjectShape,
} from "../../src/Workflow/AutomationRun.do.ts"
import { makeAutomationRunExecutor } from "../../src/Workflow/AutomationRunExecutor.ts"
import { AutomationRunExecutor } from "../../src/Workflow/AutomationRunExecutorService.ts"

// This Worker hosts these classes too, under their own names, so the ones of the released API
// Worker are bound under others.
const ReleasedAutomationDO = Cloudflare.DurableObject<AutomationDO, AutomationObjectShape>()(
	"ReleasedAutomationDO",
	{ className: "AutomationDO" },
)
const ReleasedAutomationRunDO = Cloudflare.DurableObject<
	AutomationRunDO,
	AutomationRunObjectShape
>()("ReleasedAutomationRunDO", { className: "AutomationRunDO" })

/** The stack's `ApiWorker`, typed as the host of the classes above. */
class ReleasedApiWorker extends Cloudflare.Worker<
	ReleasedApiWorker,
	Record<never, never>,
	AutomationDO | AutomationRunDO
>()(API_WORKER_ID) {}

/** This release's API over the Automation and run objects the `ApiWorker` of the stack hosts. */
export class NewApi extends Cloudflare.Worker<NewApi, Record<never, never>>()("NewApi") {}

export default NewApi.make(
	Effect.map(apiWorkerEnvProps, (envProps) => ({
		...API_WORKER_PROPS,
		...envProps,
		main: import.meta.url,
		dev: { port: 17_989 },
	})),
	Effect.gen(function* () {
		const scope = Option.getOrUndefined(yield* Effect.serviceOption(Scope.Scope))
		if (scope === undefined) {
			return yield* Effect.die(new Error("NewApi requires an owning instance Scope."))
		}
		// `from` binds this Worker's own class when it gets a `workerName` output instead of a Worker.
		const releasedApi = Cloudflare.Worker.ref(ReleasedApiWorker)
		const objects = Layer.merge(
			Layer.succeed(
				Context.Service<AutomationDO, Cloudflare.DurableObject<AutomationDO>>("AutomationDO"),
				yield* ReleasedAutomationDO.from(releasedApi),
			),
			Layer.succeed(
				Context.Service<AutomationRunDO, Cloudflare.DurableObject<AutomationRunDO>>(
					"AutomationRunDO",
				),
				yield* ReleasedAutomationRunDO.from(releasedApi),
			),
		)
		const services = yield* Layer.buildWithScope(ApiWorkerLive, scope)
		const runtime = yield* Cloudflare.Worker
		const automations = Context.get(
			yield* Layer.buildWithScope(AutomationClientLive.pipe(Layer.provide(objects)), scope),
			AutomationClient,
		)
		const executor = yield* makeAutomationRunExecutor.pipe(
			Effect.provideService(AutomationClient, automations),
			Scope.provide(scope),
			Effect.provide(services),
			Effect.provideService(RuntimeContext, runtime),
		)
		const { fetch } = yield* makeApiHandler.pipe(
			Effect.provideService(AutomationClient, automations),
			Effect.provideService(AutomationRunExecutor, executor),
			Scope.provide(scope),
			Effect.provide(services),
			Effect.provideService(RuntimeContext, runtime),
		)
		return { fetch }
	}),
)
