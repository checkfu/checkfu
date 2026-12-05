import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { ApiWorker } from "../../src/Api.ts"
import { apiWorkerImplementation, apiWorkerProps } from "../../src/ApiWorker.ts"
import { WEBHOOK_EGRESS_URL_ENV } from "../../src/Webhooks/WebhookEgressConfig.ts"
import { AutomationHttpNetwork } from "../../src/Workflow/AutomationHttp.ts"

export default ApiWorker.make(
	Effect.map(apiWorkerProps, (props) => ({ ...props, main: import.meta.url })),
	Effect.gen(function* () {
		const fixtureUrl = yield* Config.option(Config.String(WEBHOOK_EGRESS_URL_ENV))
		if (Option.isNone(fixtureUrl)) {
			return yield* apiWorkerImplementation
		}
		const network: typeof fetch = (target, init) => {
			const headers = new Headers(init?.headers)
			headers.set("x-workflow-fixture-target", String(target))
			return fetch(fixtureUrl.value, { ...init, headers })
		}
		return yield* apiWorkerImplementation.pipe(
			Effect.provideService(AutomationHttpNetwork, network),
		)
	}),
)
