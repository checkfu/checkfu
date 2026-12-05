import { BEARER_SEND } from "./CredentialTargetUrl.ts"
import type { CredentialAuth } from "./Schemas.ts"

export interface BearerCredentialAuth {
	readonly type: "static_bearer"
	readonly mcp_server_url: string
}

export interface OAuthCredentialAuth {
	readonly type: "mcp_oauth"
	readonly mcp_server_url: string
}

export const bearerCredentialTarget = ({ scope, send }: CredentialAuth): string | undefined =>
	scope.match === "exact" &&
	send.type === "header" &&
	send.name.toLowerCase() === BEARER_SEND.name.toLowerCase() &&
	send.value === BEARER_SEND.value
		? scope.targets[0]
		: undefined

type ScopedLike = { readonly type: "static_secret" }
type UrlAuth = BearerCredentialAuth | OAuthCredentialAuth

const isScoped = <Auth extends ScopedLike | UrlAuth>(
	auth: Auth,
): auth is Extract<Auth, ScopedLike> => auth.type === "static_secret"

const urlOf = (auth: ScopedLike | UrlAuth): string =>
	"mcp_server_url" in auth ? auth.mcp_server_url : ""

export const scopedCredentialAuth = <Auth extends ScopedLike | UrlAuth>(
	auth: Auth,
): Extract<Auth, ScopedLike> | CredentialAuth =>
	isScoped(auth)
		? auth
		: {
				type: "static_secret",
				scope: { match: "exact", targets: [urlOf(auth)] },
				send: BEARER_SEND,
			}
