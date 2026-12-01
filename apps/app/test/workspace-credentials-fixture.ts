import type { JsonVault, JsonVaultCredential } from "@checkfu/sdk/client"
import { HtmlServer } from "@effect/ui/html"
import { Effect } from "effect"
import { uncheckedCredentials } from "../src/effect-ui/WorkspaceCredentials.ts"
import type { Server, VaultOptions } from "../src/effect-ui/WorkspaceCredentials.ts"
import { emptyWorkspace } from "../src/effect-ui/WorkspaceData.ts"
import type { Workspace } from "../src/effect-ui/WorkspaceData.ts"
import { WorkspaceCredentialOptions } from "../src/pages/WorkspaceCredentialOptions.ts"

export const credentialOptions = ({
	workspace,
	vaults,
	credentials,
	servers = [],
	availability,
	checking = false,
	error,
}: {
	readonly workspace: Partial<Workspace>
	readonly vaults: ReadonlyArray<JsonVault>
	readonly credentials: ReadonlyArray<JsonVaultCredential>
	readonly servers?: ReadonlyArray<Server>
	readonly availability?: Partial<VaultOptions>
	readonly checking?: boolean
	readonly error?: { readonly server: string; readonly message: string }
}) => {
	const names = vaults.flatMap(({ id, display_name, archived_at }) =>
		archived_at === null ? [{ id, name: display_name ?? id }] : [],
	)
	const items = credentials.flatMap(({ id, vault_id, display_name, auth }) =>
		auth.type === "static_secret" && auth.scope !== undefined
			? [{ id, vault_id, display_name, scope: auth.scope }]
			: [],
	)
	return {
		workspace: { ...emptyWorkspace, ...workspace },
		vaultOptions: { items: names, waiting: false, more: false, ...availability },
		checks: { ...uncheckedCredentials, vaults: names, items },
		servers,
		checking,
		error,
	}
}

export const renderCredentials = async (props: ReturnType<typeof credentialOptions>) =>
	(await Effect.runPromise(HtmlServer.renderToHtml(WorkspaceCredentialOptions, props))).html
