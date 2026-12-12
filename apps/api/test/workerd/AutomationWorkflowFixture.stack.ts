import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import { ApiWorker } from "../../src/Api.ts"
import ApiWorkerLive from "../../src/ApiWorker.ts"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import type { SessionHostWorker } from "../../src/Harness/SessionHost.ts"
import type SessionHostWorkerLive from "../../src/Harness/SessionHostWorker.ts"
import RepoWorkerLive from "../../src/Repo/RepoWorker.ts"
import TenantWorkerLive from "../../src/Tenant/TenantWorker.ts"
import { customDomains } from "../../src/CustomDomain.ts"
import UnusedPiHarness from "./UnusedPiHarness.ts"

export const automationWorkflowStack = (
	name: string,
	includeMcp: boolean,
	apiWorker = ApiWorkerLive,
	sessionHost: Layer.Layer<
		SessionHostWorker,
		never,
		Layer.Services<typeof SessionHostWorkerLive>
	> = UnusedPiHarness,
) =>
	Alchemy.Stack(
		name,
		{
			providers: Cloudflare.providers(),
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
		}).pipe(Effect.provide([sessionHost, TenantWorkerLive, RepoWorkerLive, apiWorker]), (stack) =>
			Effect.andThen(customDomains, stack),
		),
	)

export default automationWorkflowStack("AutomationWorkflowFixture", true)
