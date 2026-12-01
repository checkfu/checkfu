import * as Cloudflare from "@alchemy.run/cloudflare"
import { providers as domainProviders } from "@alchemy.run/domain/Cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { publishDomainOnlyWhenRouted } from "../../../../alchemy.run.ts"
import { ApiWorker } from "../../src/Api.ts"
import ApiWorkerLive from "../../src/ApiWorker.ts"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import ContentWorkerLive from "../../src/Content/ContentWorker.ts"
import { customDomains } from "../../src/CustomDomain.ts"
import { AlternateHarnessWorker } from "../../src/Harness/AlternateHarness.ts"
import { PiHarnessWorker } from "../../src/Pi/PiHarness.ts"

// Graphs in these journeys use pure nodes, approval and child workflows. The production API
// still needs both harness bindings at startup, so give it a Worker that fails any unexpected call.
const unusedHarness = (name: string) =>
	Cloudflare.Worker(name, {
		main: import.meta.resolve("./UnusedWorkflowHarness.ts"),
		compatibility: { date: COMPATIBILITY_DATE },
		observability: { enabled: false },
	})

export default Alchemy.Stack(
	"AutomationWorkflowFixture",
	{
		providers: Layer.mergeAll(Cloudflare.providers(), domainProviders()),
		state: Alchemy.localState(),
	},
	Effect.gen(function* () {
		yield* unusedHarness(AlternateHarnessWorker.LogicalId)
		yield* unusedHarness(PiHarnessWorker.LogicalId)
		const api = yield* ApiWorker
		yield* Cloudflare.Worker("McpWorker", {
			main: import.meta.resolve("../../../mcp/src/Worker.ts"),
			compatibility: { date: COMPATIBILITY_DATE },
			observability: { enabled: false },
			env: { API: api },
		})
		return { url: api.url }
	}).pipe(
		Effect.provide([ContentWorkerLive, ApiWorkerLive]),
		publishDomainOnlyWhenRouted,
		(stack) => Effect.andThen(customDomains, stack),
	),
)
