import { BEARER_SEND } from "./CredentialTargetUrl.ts"
import type { CredentialAuth } from "./Schemas.ts"

export interface BearerCredentialAuth {
	readonly type: "static_bearer"
	readonly mcp_server_url: string
}

export const bearerCredentialTarget = ({ scope, send }: CredentialAuth): string | undefined =>
	scope.match === "exact" &&
	send.type === "header" &&
	send.name.toLowerCase() === BEARER_SEND.name.toLowerCase() &&
	send.value === BEARER_SEND.value
		? scope.targets[0]
		: undefined

export const scopedCredentialAuth = <Scoped extends { readonly type: "static_secret" }>(
	auth: Scoped | BearerCredentialAuth,
): Scoped | CredentialAuth =>
	auth.type === "static_secret"
		? auth
		: {
				type: "static_secret",
				scope: { match: "exact", targets: [auth.mcp_server_url] },
				send: BEARER_SEND,
			}
