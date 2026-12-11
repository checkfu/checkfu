import * as Cloudflare from "@alchemy.run/cloudflare"
import { McpEventRegistration } from "@checkfu/domain/Automation/McpEventRegistration.external"
import type { McpEventSubscriptionConfiguration } from "@checkfu/domain/Automation/McpEventSubscription.aggregate"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { makeWorkspaceCredentialCheck } from "../Connection/WorkspaceCredentials.ts"
import { SessionHostWorker } from "../Harness/SessionHost.ts"
import { makeMcpEventControl } from "./McpEventControl.ts"
import { McpEventSigning } from "./McpEventSigning.ts"

type ReadSigningSecret = (subscriptionId: string) => Effect.Effect<Redacted.Redacted<string> | null>

const decodeArguments = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))
const targetOf = (configuration: typeof McpEventSubscriptionConfiguration.Type) =>
	Option.map(decodeArguments(configuration.arguments_json), (args) => ({
		workspaceId: configuration.workspace_id,
		vaultId: configuration.vault_id,
		credentialId: configuration.credential_id,
		authorization: configuration.credential_revision,
		address: configuration.address,
		name: configuration.event,
		callbackUrl: configuration.callback_url,
		args,
	}))

export const makeMcpEventRegistration = (
	control: Pick<ReturnType<typeof makeMcpEventControl>, "subscribe" | "remove">,
	readSigningSecret: ReadSigningSecret,
) =>
	McpEventRegistration.of({
		lease: Effect.fnUntraced(function* ({
			subscription_id,
			configuration,
			attempt,
			expected_remote_id,
		}) {
			const target = targetOf(configuration)
			if (Option.isNone(target)) {
				return { lease: null }
			}
			const secret = yield* readSigningSecret(subscription_id)
			if (secret === null) {
				return { lease: null }
			}
			const result = yield* control.subscribe(
				target.value,
				`${subscription_id}/lease/${attempt}`,
				secret,
				yield* Clock.currentTimeMillis,
				expected_remote_id ?? undefined,
			)
			return result.status === "confirmed"
				? { lease: { remote_id: result.id, refresh_before: Date.parse(result.refreshBefore) } }
				: { lease: null }
		}),
		remove: Effect.fnUntraced(function* ({ subscription_id, configuration }) {
			const target = targetOf(configuration)
			if (Option.isNone(target)) {
				return { removed: false }
			}
			const result = yield* control.remove(target.value, `${subscription_id}/cleanup`)
			return { removed: result.status === "removed" }
		}),
	})

export const McpEventRegistrationLive = McpEventRegistration.toLayer(
	Effect.gen(function* () {
		const host = yield* Cloudflare.Workers.bindWorker(SessionHostWorker)
		const readSigningSecret = yield* McpEventSigning
		const owned = yield* makeWorkspaceCredentialCheck
		const control = makeMcpEventControl(host, ({ workspaceId, vaultId, credentialId }) =>
			owned(workspaceId, { vault_id: vaultId, credential_id: credentialId }),
		)
		return makeMcpEventRegistration(control, readSigningSecret)
	}),
)
