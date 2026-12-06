import { BEARER_SEND, credentialHostTarget } from "./CredentialTargetUrl.ts"
import type { CredentialAuth } from "./Schemas.ts"

export interface BearerCredentialAuth {
	readonly type: "static_bearer"
	readonly mcp_server_url: string
}

export interface OAuthCredentialAuth {
	readonly type: "mcp_oauth"
	readonly mcp_server_url: string
}

export interface EnvironmentVariableCredentialAuth {
	readonly type: "environment_variable"
	readonly name: string
	readonly allowed_hosts: ReadonlyArray<string>
	readonly send: CredentialAuth["send"]
}

export const bearerCredentialTarget = ({ scope, send }: CredentialAuth): string | undefined =>
	scope.match === "exact" &&
	send.type === "header" &&
	send.name.toLowerCase() === BEARER_SEND.name.toLowerCase() &&
	send.value === BEARER_SEND.value
		? scope.targets[0]
		: undefined

export const environmentVariableBinding = ({
	allowed_hosts,
	send,
}: Pick<EnvironmentVariableCredentialAuth, "allowed_hosts" | "send">): CredentialAuth => ({
	type: "static_secret",
	scope: { match: "prefix", targets: allowed_hosts.map(credentialHostTarget) },
	send,
})

type ScopedLike = { readonly type: "static_secret" }
type OtherAuth = BearerCredentialAuth | OAuthCredentialAuth | EnvironmentVariableCredentialAuth

const isScoped = <Auth extends ScopedLike | OtherAuth>(
	auth: Auth,
): auth is Extract<Auth, ScopedLike> => auth.type === "static_secret"

const bindingOf = (auth: ScopedLike | OtherAuth): CredentialAuth =>
	"allowed_hosts" in auth
		? environmentVariableBinding(auth)
		: {
				type: "static_secret",
				scope: { match: "exact", targets: ["mcp_server_url" in auth ? auth.mcp_server_url : ""] },
				send: BEARER_SEND,
			}

export const scopedCredentialAuth = <Auth extends ScopedLike | OtherAuth>(
	auth: Auth,
): Extract<Auth, ScopedLike> | CredentialAuth => (isScoped(auth) ? auth : bindingOf(auth))
