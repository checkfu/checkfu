import { expect, it } from "vitest"
import { readableTokens } from "../src/Connection/OAuthHttp.ts"
import { readBearer, tokenAnswer } from "../src/Connection/TokenResponse.ts"

it("reads a token answer with null fields, no type and a lifetime written as text", () => {
	expect(
		tokenAnswer({ access_token: "fixture-access", refresh_token: null, expires_in: null }),
	).toEqual({ access_token: "fixture-access", token_type: "Bearer" })
	expect(tokenAnswer({ access_token: "fixture-access", refresh_token: "" })).toEqual({
		access_token: "fixture-access",
		token_type: "Bearer",
	})
	expect(
		tokenAnswer({
			access_token: "fixture-access",
			token_type: "bearer",
			expires_in: "3600",
			refresh_token: "fixture-refresh",
			scope: "read",
			id_token: "ignored",
		}),
	).toEqual({
		access_token: "fixture-access",
		token_type: "bearer",
		expires_in: 3600,
		refresh_token: "fixture-refresh",
		scope: "read",
	})
	expect(tokenAnswer({ access_token: "fixture-access", expires_in: 0 })).toMatchObject({
		expires_in: 0,
	})
})

it("reads no token from a body without an access token, with an error, or with a lifetime that is no number", () => {
	expect(tokenAnswer({ token_type: "Bearer" })).toBeNull()
	expect(tokenAnswer({ access_token: "" })).toBeNull()
	expect(tokenAnswer({ access_token: "fixture-access", expires_in: "soon" })).toBeNull()
	expect(tokenAnswer({ access_token: "fixture-access", expires_in: "" })).toBeNull()
	expect(tokenAnswer({ access_token: "fixture-access", error: "invalid_grant" })).toBeNull()
	expect(tokenAnswer(null)).toBeNull()
})

it("reads scopes given as a list as one string, and an empty scope as none", () => {
	expect(tokenAnswer({ access_token: "fixture-access", scope: ["read", "write"] })).toEqual({
		access_token: "fixture-access",
		token_type: "Bearer",
		scope: "read write",
	})
	for (const scope of ["", " ", []]) {
		expect(tokenAnswer({ access_token: "fixture-access", scope })).toEqual({
			access_token: "fixture-access",
			token_type: "Bearer",
		})
	}
	expect(tokenAnswer({ access_token: "fixture-access", scope: { read: true } })).toBeNull()
	expect(tokenAnswer({ access_token: "fixture-access", scope: ["read", 1] })).toBeNull()
})

it("hands the client library an empty answer for a body it reads no token from", async () => {
	const handed = async (body: BodyInit) => (await readableTokens(new Response(body))).text()
	for (const body of [
		{ access_token: "fixture-access", token_type: "Bearer", error: "slow_down" },
		{ access_token: "", token_type: "Bearer" },
		{ access_token: "fixture-access", token_type: "Bearer", expires_in: "" },
	]) {
		expect(await handed(JSON.stringify(body))).toBe("{}")
	}
	expect(await handed("not JSON")).toBe("{}")
	expect(await handed(JSON.stringify({ access_token: "fixture-access", scope: null }))).toBe(
		JSON.stringify({ access_token: "fixture-access", token_type: "Bearer" }),
	)
})

it("holds a minted token whose answer states no lifetime for five minutes", async () => {
	const minted = (body: unknown) => readBearer(Response.json(body), 1000)
	expect(await minted({ access_token: "fixture-access", token_type: "Bearer" })).toEqual({
		token: "fixture-access",
		expiresAt: 301_000,
	})
	expect(await minted({ access_token: "fixture-access", expires_in: 3600 })).toEqual({
		token: "fixture-access",
		expiresAt: 1000 + 3_300_000,
	})
	expect(await minted({ access_token: "fixture-access", expires_in: 0 })).toBeNull()
	expect(await minted({ access_token: "fixture-access", token_type: "mac" })).toBeNull()
	expect(await minted({ access_token: "fixture access", token_type: "Bearer" })).toBeNull()
})
