const invalid = () => Response.json({ error: "invalid_grant" }, { status: 400 })

// A controlled external authorization server. It validates the wire protocol;
// custody, PKCE generation, callbacks and refresh admission remain production code.
export const makeOAuthProvider = (settings: {
	readonly now: () => number
	readonly server?: string
	readonly issuer?: string
	readonly lifetimeSeconds?: number
	readonly identifiesIssuer?: boolean
	readonly requiresClient?: boolean
	readonly toolScope?: string
}) => {
	const server = settings.server ?? "https://tools.resource.test/mcp"
	const issuer = settings.issuer ?? "https://auth.provider.test"
	const identifiesIssuer = settings.identifiesIssuer !== false
	const toolScope = settings.toolScope ?? "tools:read"
	const codes = new Map<string, URL>()
	const requests: Array<Request> = []
	let exchanges = 0
	let refreshes = 0
	let sequence = 0
	let access: { readonly token: string; readonly expires: number } | undefined
	let refresh: string | undefined
	const tokens = () => {
		sequence += 1
		access = {
			token: `private-access-${sequence}`,
			expires: settings.now() + 1000 * (settings.lifetimeSeconds ?? 60),
		}
		refresh = `private-refresh-${sequence}`
		return Response.json({
			access_token: access.token,
			refresh_token: refresh,
			token_type: "Bearer",
			expires_in: settings.lifetimeSeconds ?? 60,
			scope: `${toolScope} offline_access`,
		})
	}
	const send: typeof fetch = async (input, init) => {
		const request = new Request(input, init)
		requests.push(request.clone())
		const url = new URL(request.url)
		if (url.href === server) {
			return new Response(null, {
				status: 401,
				headers: {
					"www-authenticate": `Bearer resource_metadata="${new URL(server).origin}/.well-known/oauth-protected-resource", scope="tools:read"`,
				},
			})
		}
		if (url.href === new URL(server).origin + "/.well-known/oauth-protected-resource") {
			return Response.json({ resource: server, authorization_servers: [issuer] })
		}
		if (url.href === issuer + "/.well-known/oauth-authorization-server") {
			return Response.json({
				issuer,
				authorization_endpoint: issuer + "/authorize",
				token_endpoint: issuer + "/token",
				response_types_supported: ["code"],
				code_challenge_methods_supported: ["S256"],
				token_endpoint_auth_methods_supported: ["none"],
				client_id_metadata_document_supported: !settings.requiresClient,
				authorization_response_iss_parameter_supported: identifiesIssuer,
				scopes_supported: [toolScope, "offline_access"],
			})
		}
		if (url.href !== issuer + "/token" || request.method !== "POST") {
			return new Response(null, { status: 404 })
		}
		const body = new URLSearchParams(await request.text())
		if (request.redirect !== "manual" || body.get("resource") !== server) {
			return invalid()
		}
		if (body.get("grant_type") === "refresh_token") {
			refreshes += 1
			if (refresh === undefined || body.get("refresh_token") !== refresh) {
				return invalid()
			}
			return tokens()
		}
		exchanges += 1
		const code = body.get("code") ?? ""
		const authorization = codes.get(code)
		if (authorization === undefined) {
			return invalid()
		}
		const digest = new Uint8Array(
			await crypto.subtle.digest(
				"SHA-256",
				new TextEncoder().encode(body.get("code_verifier") ?? ""),
			),
		)
		const challenge = btoa(String.fromCodePoint(...digest))
			.replaceAll("+", "-")
			.replaceAll("/", "_")
			.replace(/=+$/u, "")
		if (
			body.get("grant_type") !== "authorization_code" ||
			body.get("client_id") !== authorization.searchParams.get("client_id") ||
			body.get("redirect_uri") !== authorization.searchParams.get("redirect_uri") ||
			challenge !== authorization.searchParams.get("code_challenge")
		) {
			return invalid()
		}
		codes.delete(code)
		return tokens()
	}
	return {
		server,
		issuer,
		fetch: send,
		requests,
		counts: () => ({ exchanges, refreshes }),
		accessExpiresAt: () => access?.expires,
		invalidateRefresh: () => {
			refresh = undefined
		},
		accepts: (authorization: string | null) =>
			access !== undefined &&
			access.expires > settings.now() &&
			authorization === `Bearer ${access.token}`,
		authorize: (authorization: URL): URL => {
			const redirect = new URL(authorization.searchParams.get("redirect_uri") ?? "")
			if (
				authorization.origin !== issuer ||
				authorization.pathname !== "/authorize" ||
				authorization.searchParams.get("response_type") !== "code" ||
				authorization.searchParams.get("resource") !== server ||
				authorization.searchParams.get("code_challenge_method") !== "S256" ||
				!/^[A-Za-z0-9_-]{43}$/u.test(authorization.searchParams.get("code_challenge") ?? "") ||
				redirect.protocol !== "https:" ||
				authorization.searchParams.get("state") === null ||
				(settings.requiresClient && authorization.searchParams.get("client_id") !== "manual-client")
			) {
				throw new Error("The authorization request violates the provider contract.")
			}
			const code = `private-code-${crypto.randomUUID()}`
			codes.set(code, authorization)
			redirect.searchParams.set("state", authorization.searchParams.get("state") ?? "")
			redirect.searchParams.set("code", code)
			if (identifiesIssuer) {
				redirect.searchParams.set("iss", issuer)
			}
			return redirect
		},
	}
}
