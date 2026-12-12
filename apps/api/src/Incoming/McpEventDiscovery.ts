import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { makeWorkspaceCredentialCheck } from "../Connection/WorkspaceCredentials.ts"
import type { WorkspaceCredential } from "../Connection/WorkspaceCredentials.ts"
import { SessionHostWorker } from "../Harness/SessionHost.ts"
import { makeMcpEventControl } from "./McpEventControl.ts"

type Discover = (
	workspace: string,
	credential: WorkspaceCredential,
	address: string,
	operationId: string,
) => Effect.Effect<
	| { readonly status: "listed"; readonly events: ReadonlyArray<string> }
	| { readonly status: "refused" | "uncertain" }
>

export const McpEventDiscovery = Context.Reference<Discover | null>(
	"@checkfu/api/Incoming/McpEventDiscovery",
	{ defaultValue: () => null },
)

export const McpEventDiscoveryLive = Layer.effect(
	McpEventDiscovery,
	Effect.gen(function* () {
		const host = yield* Cloudflare.Workers.bindWorker(SessionHostWorker)
		const owned = yield* makeWorkspaceCredentialCheck
		const control = makeMcpEventControl(host, ({ workspaceId, vaultId, credentialId }) =>
			owned(workspaceId, { vault_id: vaultId, credential_id: credentialId }),
		)
		return Effect.fnUntraced(function* (
			workspaceId: string,
			credential: WorkspaceCredential,
			address: string,
			operationId: string,
		) {
			if (!(yield* owned(workspaceId, credential))) {
				return { status: "refused" as const }
			}
			const { vault_id: vaultId, credential_id: credentialId } = credential
			const authorization = yield* host.toolAuthorization(vaultId, credentialId)
			if (authorization === null) {
				return { status: "refused" as const }
			}
			return yield* control.discover(
				{ workspaceId, vaultId, credentialId, address, authorization },
				operationId,
			)
		})
	}),
)
