import { describe, expect, it } from "@effect/vitest"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { CreateCredentialBody } from "../src/Api.ts"
import { EnvironmentNetworkingInput } from "../src/Schemas.ts"
import {
	BEARER_SEND,
	CredentialSendInput,
	canonicalCredentialTarget,
	credentialBinding,
	matchesAnyTarget,
	matchesBinding,
	matchesRepositoryBinding,
	matchesTarget,
	sendAddress,
	sendHeaders,
	sentSecrets,
	tokenProblem,
} from "../src/CredentialTarget.ts"

const decode = Schema.decodeUnknownResult(CreateCredentialBody)

const secret = ({
	targets = ["https://api.example.com/v1"],
	...auth
}: {
	readonly targets?: ReadonlyArray<string>
	readonly send?: { readonly type: string; readonly [field: string]: string }
}) =>
	decode({
		auth: {
			type: "static_secret",
			scope: { match: "prefix", targets },
			send: { type: "header", name: "Authorization", value: "Bearer {token}" },
			token: Redacted.make("tok_ABCDEFGH"),
			...auth,
		},
	})

describe("matchesTarget", () => {
	it.each([
		["https://api.example.com/v1", "https://api.example.com/v1", true],
		["https://api.example.com/v1/repos", "https://api.example.com/v1", true],
		["https://api.example.com/v1?page=2", "https://api.example.com/v1", true],
		["https://API.Example.com/v1/x", "https://api.example.com/v1", true],
		["https://api.example.com/v1/x", "https://api.example.com/v1/", true],
		["https://api.example.com/v1", "https://api.example.com/v1/", true],
		["https://x.com/mcp", "https://x.com/mcp/", true],
		["https://x.com/mcp/tools", "https://x.com/mcp/", true],
		["https://x.com/mcpx", "https://x.com/mcp/", false],
		["https://x.com/mcp/a%2Fb", "https://x.com/mcp", false],
		["https://x.com/mcp/a%2fb", "https://x.com/mcp", false],
		["https://x.com/mcp/a%5Cb", "https://x.com/mcp", false],
		["https://x.com/mcp/%2E%2E/admin", "https://x.com/mcp", false],
		["https://x.com/mcp/%2e/x", "https://x.com/mcp", true],
		["https://x.com/mcp/a%2e%2e/x", "https://x.com/mcp", true],
		["https://x.com/a%2Fb", "https://x.com/", true],
		["https://x.com/scope/..;/admin", "https://x.com/scope", false],
		["https://x.com/scope/a;jsessionid=1", "https://x.com/scope", false],
		["https://x.com/scope;x/tools", "https://x.com/scope", false],
		["https://x.com/scope/a%3Bb", "https://x.com/scope", false],
		["https://x.com/scope/a%3bb", "https://x.com/scope", false],
		["https://x.com/a;b", "https://x.com/", true],
		["https://api.example.com/v1x", "https://api.example.com/v1", false],
		["https://api.example.com/mcpx", "https://api.example.com/mcp", false],
		["https://api.example.com/V1", "https://api.example.com/v1", false],
		["https://api.example.com:8443/v1", "https://api.example.com/v1", false],
		["https://api.example.com:443/v1", "https://api.example.com/v1", true],
		["https://evil.example/api.example.com/v1", "https://api.example.com/v1", false],
		["https://api.example.com.evil.example/v1", "https://api.example.com/v1", false],
		["https://user@api.example.com/v1", "https://api.example.com/v1", false],
		["https://api.example.com@evil.example/v1", "https://api.example.com/v1", false],
		["http://api.example.com/v1", "https://api.example.com/v1", false],
		["https://api.example.com/v1/../admin", "https://api.example.com/v1", false],
		["https://api.example.com/v1/%2e%2e/admin", "https://api.example.com/v1", false],
		["https://bücher.example/v1", "https://xn--bcher-kva.example/v1", true],
		["https://xn--bcher-kva.example/v1/a", "https://bücher.example/v1", true],
		["https://bucher.example/v1", "https://bücher.example/v1", false],
		["not a url", "https://api.example.com/v1", false],
		["http://127.0.0.1:9000/mcp", "http://127.0.0.1:9000/mcp", true],
		["http://127.0.0.1:9001/mcp", "http://127.0.0.1:9000/mcp", false],
		["http://example.com/mcp", "http://example.com/mcp", false],
	])("%s against %s is %s", (url, target, expected) => {
		expect(matchesTarget(url, target)).toBe(expected)
	})

	it("matches when any target does", () => {
		const targets = ["https://a.example/x", "https://b.example/"]
		expect(matchesAnyTarget("https://b.example/anything", targets)).toBe(true)
		expect(matchesAnyTarget("https://c.example/x", targets)).toBe(false)
	})

	it("drops the query and fragment of a target, and lowercases its host", () => {
		expect(canonicalCredentialTarget("https://API.example.com/v1?x=1#top")).toBe(
			"https://api.example.com/v1",
		)
	})

	it("drops a target's trailing slash, except at the root", () => {
		expect(canonicalCredentialTarget("https://x.com/mcp/")).toBe("https://x.com/mcp")
		expect(canonicalCredentialTarget("https://x.com/mcp//")).toBe("https://x.com/mcp")
		expect(canonicalCredentialTarget("https://x.com/")).toBe("https://x.com/")
	})
})

describe("matchesRepositoryBinding", () => {
	it.each([
		["https://github.com/acme/api/info/refs", "https://github.com/acme/api.git", true],
		["https://github.com/acme/api.git/info/refs", "https://github.com/acme/api", true],
		["https://github.com/acme/api.git/info/refs", "https://github.com/acme/api.git", true],
		["https://github.com/acme/api", "https://github.com/acme/api.git/", true],
		["https://github.com/acme/api.git/info/refs", "https://github.com/acme", true],
		["https://github.com/acme/api-internal/info/refs", "https://github.com/acme/api.git", false],
		["https://github.com/acme/api-internal.git/info/refs", "https://github.com/acme/api", false],
		["https://github.com/acme/api.gitx/info/refs", "https://github.com/acme/api", false],
		["https://github.com/acme/api.gitx/info/refs", "https://github.com/acme/api.git", false],
		["https://github.com/acme/api.git.git/info/refs", "https://github.com/acme/api", false],
		["https://github.com/acme/API.git/info/refs", "https://github.com/acme/api", false],
		["https://github.com/acme/api.GIT/info/refs", "https://github.com/acme/api", false],
		["https://github.com/other/api.git/info/refs", "https://github.com/acme/api", false],
		["https://github.com/acme/.git/config", "https://github.com/acme/", true],
		["https://github.com/acme.git/api", "https://github.com/acme/api", false],
		["https://github.com/acme/...git/evil/repo", "https://github.com/evil/repo", false],
		["https://github.com/acme/a%70i.git/info/refs", "https://github.com/acme/a%70i", false],
		["https://github.com/acme/api/docs.git", "https://github.com/acme/api/docs", false],
		["https://github.com:8443/acme/api.git", "https://github.com:8443/acme/api", false],
		["https://api.github.com/acme/api.git", "https://api.github.com/acme/api", false],
		["https://git.example/acme/api.git/info/refs", "https://git.example/acme/api", false],
		["https://git.example/acme/api/info/refs", "https://git.example/acme/api.git", false],
	])("%s against %s is %s", (url, target, expected) => {
		expect(matchesRepositoryBinding({ match: "prefix", targets: [target] }, url)).toBe(expected)
	})

	it("leaves an exact scope as it is", () => {
		const targets = ["https://github.com/acme/api.git"]
		expect(
			matchesRepositoryBinding({ match: "exact", targets }, "https://github.com/acme/api"),
		).toBe(false)
	})
})

describe("send rules", () => {
	it("fills a header template", () => {
		expect(
			sendHeaders({ type: "header", name: "X-Api-Key", value: "key={token}" }, "s3cret"),
		).toEqual([["X-Api-Key", "key=s3cret"]])
	})

	it("lists every form a sent token takes, for scrubbing", () => {
		const pair = "s3cret:X"
		expect(sentSecrets({ type: "basic", username: "{token}", password: "X" }, "s3cret")).toEqual([
			"s3cret",
			pair,
			btoa(pair),
			`Basic ${btoa(pair)}`,
		])
		expect(sentSecrets({ type: "header", name: "X-Key", value: "k={token}" }, "s3cret")).toEqual([
			"s3cret",
			"k=s3cret",
		])
		const unicode = "fixture:秘語"
		const bytes = String.fromCharCode(...new TextEncoder().encode(unicode))
		const encoded = btoa(bytes)
		const send = { type: "header", name: "authorization", value: "Basic {token}" } as const
		expect(sentSecrets(send, encoded)).toEqual(
			expect.arrayContaining([encoded, `Basic ${encoded}`, unicode, "秘語"]),
		)
	})

	it("builds Basic auth from the username and password templates", () => {
		expect(sendHeaders({ type: "basic", username: "{token}", password: "X" }, "s3cret")).toEqual([
			["Authorization", `Basic ${btoa("s3cret:X")}`],
		])
	})

	it("accepts a query parameter rule and refuses a name that is not one parameter", () => {
		expect(secret({ send: { type: "query", name: "api_key" } })._tag).toBe("Success")
		for (const name of ["", "a&b", "a=b", "a b", "a#b", "{token}"]) {
			expect(secret({ send: { type: "query", name } })._tag, name).toBe("Failure")
		}
	})

	it("sets a query credential in place of the caller's value and sends no header", () => {
		const send = { type: "query", name: "key" } as const
		expect(sendHeaders(send, "s3cret")).toEqual([])
		expect(sentSecrets(send, "s3cret")).toEqual(["s3cret"])
		expect(sendAddress(send, "s 3&cret", "https://api.example.com/v1/items?key=mine&page=2")).toBe(
			"https://api.example.com/v1/items?page=2&key=s%203%26cret",
		)
		expect(sendAddress(send, "s3cret", "https://api.example.com/v1/items")).toBe(
			"https://api.example.com/v1/items?key=s3cret",
		)
	})

	it("treats an MCP server token as a bearer token for its server URL", () => {
		expect(
			credentialBinding({
				type: "static_secret",
				scope: { match: "exact", targets: ["https://mcp.example.com/mcp"] },
				send: { type: "header", name: "Authorization", value: "Bearer {token}" },
			}),
		).toEqual({ match: "exact", targets: ["https://mcp.example.com/mcp"], send: BEARER_SEND })
	})
})

describe("an API token's contract", () => {
	it("accepts a header rule and canonicalizes its targets", () => {
		const decoded = secret({ targets: ["https://API.example.com/v1?x=1"] })
		expect(decoded._tag).toBe("Success")
		if (decoded._tag === "Success" && decoded.success.auth.type === "static_secret") {
			expect(decoded.success.auth.scope.targets).toEqual(["https://api.example.com/v1"])
		}
	})

	it.each([
		["a header name with a space", { send: { type: "header", name: "X Key", value: "{token}" } }],
		[
			"a header that cannot carry a credential",
			{ send: { type: "header", name: "Cookie", value: "{token}" } },
		],
		["a hop-by-hop header", { send: { type: "header", name: "Connection", value: "{token}" } }],
		["the content type", { send: { type: "header", name: "CoNtEnT-TyPe", value: "{token}" } }],
		[
			"the protocol's session ID",
			{ send: { type: "header", name: "Mcp-Session-Id", value: "{token}" } },
		],
		[
			"a template without the token",
			{ send: { type: "header", name: "Authorization", value: "Bearer" } },
		],
		[
			"a template with the token twice",
			{ send: { type: "header", name: "X-Key", value: "{token}{token}" } },
		],
		[
			"Basic auth using the token twice",
			{ send: { type: "basic", username: "{token}", password: "{token}" } },
		],
		["Basic auth without the token", { send: { type: "basic", username: "me", password: "x" } }],
		["a username with a colon", { send: { type: "basic", username: "a:{token}", password: "" } }],
		[
			"a template on two lines",
			{ send: { type: "header", name: "X-Key", value: "{token}\nX-Other: 1" } },
		],
		["an http target", { targets: ["http://api.example.com/v1"] }],
		["a target with an encoded slash", { targets: ["https://api.example.com/a%2Fb"] }],
		["a target with an encoded backslash", { targets: ["https://api.example.com/a%5cb"] }],
		["a target with a user name", { targets: ["https://me@api.example.com/v1"] }],
		["no targets", { targets: [] }],
		["the same target twice", { targets: ["https://a.example/", "https://a.example/"] }],
		[
			"more than 8 targets",
			{ targets: Array.from({ length: 9 }, (_, index) => `https://t${index}.example/`) },
		],
	])("refuses %s", (_, auth) => {
		expect(secret(auth)._tag).toBe("Failure")
	})
})

describe("an MCP server token", () => {
	const binding = credentialBinding({
		type: "static_secret",
		scope: { match: "exact", targets: ["https://mcp.example.com/mcp?tenant=a"] },
		send: { type: "header", name: "Authorization", value: "Bearer {token}" },
	})

	it("matches only its exact URL, query included", () => {
		expect(binding.match).toBe("exact")
		expect(matchesBinding(binding, "https://mcp.example.com/mcp?tenant=a")).toBe(true)
		expect(matchesBinding(binding, "https://MCP.example.com/mcp?tenant=a")).toBe(true)
		expect(matchesBinding(binding, "https://mcp.example.com/mcp?tenant=b")).toBe(false)
		expect(matchesBinding(binding, "https://mcp.example.com/mcp/admin?tenant=a")).toBe(false)
		expect(matchesBinding(binding, "https://mcp.example.com/mcp")).toBe(false)
	})
})

describe("a token sent as a Basic username", () => {
	it("may not contain a colon", () => {
		const asUsername = { type: "basic" as const, username: "{token}", password: "X" }
		expect(tokenProblem(asUsername, "abc:def")).toContain("colon")
		expect(tokenProblem(asUsername, "abcdef")).toBeUndefined()
		expect(
			tokenProblem({ type: "basic", username: "me", password: "{token}" }, "abc:def"),
		).toBeUndefined()
	})
})

describe("a service account key sent as jwt_bearer", () => {
	const send = { type: "jwt_bearer" as const }
	const privateKey =
		"-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----\n"
	const file = (fields: Record<string, string>) => btoa(JSON.stringify(fields, null, 2))
	const key = file({ client_email: "app@project.iam.gserviceaccount.com", private_key: privateKey })

	it("is a base64 key file with a client email and a PKCS #8 private key", () => {
		expect(tokenProblem(send, key)).toBeUndefined()
		for (const unusable of [
			JSON.stringify({ client_email: "app@project.example", private_key: privateKey }),
			file({ client_email: "app@project.example" }),
			file({ client_email: "not an email", private_key: privateKey }),
			file({
				client_email: "app@project.example",
				private_key: privateKey.replaceAll("PRIVATE KEY", "RSA PRIVATE KEY"),
			}),
			"bm90IGpzb24=",
		]) {
			expect(tokenProblem(send, unusable)).toContain("service account key file")
		}
	})

	it("is never sent as a header or in the address, and every form of it is scrubbed", () => {
		expect(sendHeaders(send, key)).toEqual([])
		expect(sendAddress(send, key, "https://oauth2.googleapis.com/token")).toBe(
			"https://oauth2.googleapis.com/token",
		)
		expect(sentSecrets(send, key)).toEqual(
			expect.arrayContaining([key, atob(key), privateKey, "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC"]),
		)
	})

	it("may name an https token address and scopes for an access token, and nothing looser", () => {
		const accepts = Schema.is(CredentialSendInput)
		const tokenUrl = "https://sts.example.com/token"
		expect(accepts({ type: "jwt_bearer", token_url: tokenUrl })).toBe(true)
		expect(
			accepts({ type: "jwt_bearer", token_url: tokenUrl, scopes: ["a.read", "b:write"] }),
		).toBe(true)
		const withUrl = { type: "jwt_bearer" as const, token_url: tokenUrl }
		expect(sendHeaders(withUrl, key)).toEqual([])
		expect(sentSecrets(withUrl, key)).toEqual(sentSecrets(send, key))
		for (const refused of [
			{ type: "jwt_bearer", scopes: ["a.read"] },
			{ type: "jwt_bearer", token_url: "http://sts.example.com/token" },
			{ type: "jwt_bearer", token_url: "http://localhost/token" },
			{ type: "jwt_bearer", token_url: "https://localhost/token" },
			{ type: "jwt_bearer", token_url: "https://10.0.0.8/token" },
			{ type: "jwt_bearer", token_url: "https://sts.internal/token" },
			{ type: "jwt_bearer", token_url: "https://user:pass@sts.example.com/token" },
			{ type: "jwt_bearer", token_url: `${tokenUrl}?audience=other` },
			{ type: "jwt_bearer", token_url: `${tokenUrl}#part` },
			{ type: "jwt_bearer", token_url: "https://sts.example.com/a%2Ftoken" },
			{ type: "jwt_bearer", token_url: "not a url" },
			{ type: "jwt_bearer", token_url: tokenUrl, scopes: ["two words"] },
			{ type: "jwt_bearer", token_url: tokenUrl, scopes: [""] },
			{ type: "jwt_bearer", token_url: tokenUrl, scopes: Array.from({ length: 33 }, () => "s") },
		]) {
			expect(accepts(refused), JSON.stringify(refused)).toBe(false)
		}
	})
})

describe("an OAuth client sent as client_credentials", () => {
	const accepts = Schema.is(CredentialSendInput)
	const tokenUrl = "https://login.example.com/oauth/token"
	const send = { type: "client_credentials" as const, token_url: tokenUrl }
	const token = "client-1:shh/secret:with-colon"

	it("is a client ID and a client secret joined by the first colon", () => {
		expect(tokenProblem(send, token)).toBeUndefined()
		for (const unusable of ["client-1-and-nothing-else", ":secret-only", "client-only:"]) {
			expect(tokenProblem(send, unusable)).toContain("client_id:client_secret")
		}
	})

	it("is never sent as a header or in the address, and the secret and its Basic form are scrubbed", () => {
		expect(sendHeaders(send, token)).toEqual([])
		expect(sendAddress(send, token, "https://api.example.com/v1")).toBe(
			"https://api.example.com/v1",
		)
		const basic = btoa("client-1:shh%2Fsecret%3Awith-colon")
		expect(sentSecrets(send, token)).toEqual([
			token,
			"shh/secret:with-colon",
			basic,
			`Basic ${basic}`,
		])
		expect(sentSecrets(send, "unusable")).toEqual(["unusable"])
	})

	it("names a public https token address, with optional scopes, audience and client auth, and nothing looser", () => {
		expect(accepts(send)).toBe(true)
		expect(
			accepts({
				...send,
				scopes: ["a.read", "b:write"],
				audience: "https://api.example.com/",
				client_auth: "body",
			}),
		).toBe(true)
		expect(accepts({ ...send, client_auth: "basic" })).toBe(true)
		for (const refused of [
			{ type: "client_credentials" },
			{ ...send, token_url: "http://login.example.com/token" },
			{ ...send, token_url: "https://localhost/token" },
			{ ...send, token_url: "https://192.168.1.4/token" },
			{ ...send, token_url: "https://user:pass@login.example.com/token" },
			{ ...send, token_url: `${tokenUrl}?audience=other` },
			{ ...send, token_url: "not a url" },
			{ ...send, scopes: ["two words"] },
			{ ...send, scopes: Array.from({ length: 33 }, () => "s") },
			{ ...send, audience: "" },
			{ ...send, audience: "two words" },
			{ ...send, client_auth: "none" },
		]) {
			expect(accepts(refused), JSON.stringify(refused)).toBe(false)
		}
	})
})

describe("an environment's allowed hosts", () => {
	it("takes a host with the HTTPS port as the bare host, and keeps any other port", () => {
		expect(
			Schema.decodeSync(EnvironmentNetworkingInput)({
				type: "limited",
				allow_mcp_servers: false,
				allow_package_managers: false,
				allowed_hosts: ["Example.com:443", "api.example:8443", "plain.example"],
			}),
		).toMatchObject({ allowed_hosts: ["example.com", "api.example:8443", "plain.example"] })
	})
})

describe("a credential's allowed hosts", () => {
	it("says what it expected instead of an address", () => {
		expect(() =>
			Schema.decodeUnknownSync(CreateCredentialBody)({
				auth: {
					type: "environment_variable",
					name: "MY_KEY",
					allowed_hosts: ["https://api.example/v1"],
					token: "test-value",
				},
			}),
		).toThrow("Expected a host name")
	})
})
