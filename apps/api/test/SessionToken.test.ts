import { expect, it } from "vitest"
import {
	SESSION_TOKEN_PREFIX,
	mintSessionToken,
	verifySessionToken,
} from "../src/Session/SessionToken.ts"

it("mints and verifies browser-safe ses_tok_ session-scoped tokens and rejects tampering or expiry", async () => {
	const secret = "test-signing-secret-32-bytes-long!"
	const token = await mintSessionToken(
		{
			tenantId: "t_acme",
			sessionId: "sess_browser",
			scopes: ["events:read", "actions:respond"],
			iat: 1000,
			exp: 2000,
		},
		[secret],
	)
	expect(token.startsWith(SESSION_TOKEN_PREFIX)).toBe(true)
	expect(await verifySessionToken(token, [secret], 1500)).toEqual({
		tenantId: "t_acme",
		sessionId: "sess_browser",
		scopes: ["events:read", "actions:respond"],
		iat: 1000,
		exp: 2000,
	})
	// Expired
	expect(await verifySessionToken(token, [secret], 2001)).toBeNull()
	// Wrong secret
	expect(await verifySessionToken(token, ["wrong-secret"], 1500)).toBeNull()
	expect(await verifySessionToken(token, [], 1500)).toBeNull()
	// A rotation signs with the first key and verifies with every one
	expect(await verifySessionToken(token, ["next-secret", secret], 1500)).not.toBeNull()
	// Tampered signature
	const tampered = `${token.slice(0, -2)}${token.at(-2) === "A" ? "B" : "A"}${token.slice(-1)}`
	expect(tampered).not.toBe(token)
	expect(await verifySessionToken(tampered, [secret], 1500)).toBeNull()
})
