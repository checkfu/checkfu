import { CatalogPoll, CatalogPollFailed } from "@checkfu/domain/Automation/CatalogPoll.external"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import { makeWorkspaceCredentialCheck } from "../Connection/WorkspaceCredentials.ts"
import { SessionHostWorker } from "../Harness/SessionHost.ts"
import { harnessCall } from "../HarnessCall.ts"

const failure = CatalogPollFailed.make({})

export const AutomationCatalogPollLive = CatalogPoll.toLayer(
	Effect.gen(function* () {
		const harness = yield* Cloudflare.Workers.bindWorker(SessionHostWorker)
		const hasCredential = yield* makeWorkspaceCredentialCheck
		return CatalogPoll.of({
			read: Effect.fn(function* ({ workspace_id, call_id, polling, at, cursor }) {
				if (!(yield* hasCredential(workspace_id, polling.credential))) {
					return yield* Effect.fail(failure)
				}
				const { vault_id, credential_id } = polling.credential
				const result = yield* harnessCall(
					harness.catalogPoll(
						vault_id,
						credential_id,
						{
							source: polling.source,
							poll: polling.poll,
							settings: polling.settings ?? {},
							inputs: polling.inputs ?? {},
							nowMs: at,
							cursor,
						},
						call_id,
					),
				).pipe(Effect.mapError(() => failure))
				if (!result.ok) {
					return yield* Effect.fail(failure)
				}
				return { page: { items: result.items, cursor: result.cursor } }
			}),
		})
	}),
)
