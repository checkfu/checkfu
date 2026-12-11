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
import TenantWorkerLive from "../../src/Tenant/TenantWorker.ts"
import { customDomains } from "../../src/CustomDomain.ts"
import UnusedAlternateHarness from "./UnusedAlternateHarness.ts"
import UnusedPiHarness from "./UnusedPiHarness.ts"

export const automationWorkflowStack = (
	name: string,
	includeMcp: boolean,
	apiWorker = ApiWorkerLive,
	sessionHost = UnusedPiHarness,
) =>
	Alchemy.Stack(
		name,
		{
			providers: Layer.mergeAll(Cloudflare.providers(), domainProviders()),
			state: Alchemy.localState(),
		},
		Effect.gen(function* () {
			const api = yield* ApiWorker
			if (includeMcp) {
				yield* Cloudflare.Worker("McpWorker", {
					main: import.meta.resolve("../../../mcp/src/Worker.ts"),
					compatibility: { date: COMPATIBILITY_DATE },
					observability: { enabled: false },
					env: { API: api },
				})
			}
			return { url: api.url }
		}).pipe(
			Effect.provide([
				UnusedAlternateHarness,
				sessionHost,
				ContentWorkerLive,
				TenantWorkerLive,
				apiWorker,
			]),
			publishDomainOnlyWhenRouted,
			(stack) => Effect.andThen(customDomains, stack),
		),
	)

export default automationWorkflowStack("AutomationWorkflowFixture", true)
