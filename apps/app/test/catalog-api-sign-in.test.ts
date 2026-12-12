import { expect, it } from "vitest"
import { signInOption } from "../src/pages/CatalogApiSignIn.ts"

it("offers sign-in only for catalog OAuth options the host can complete", () => {
	expect(signInOption("github", {})).toMatchObject({
		ready: true,
		authorizationUrl: "https://github.com/login/oauth/authorize",
	})
	expect(signInOption("slack", {})).toBeUndefined()
	expect(signInOption("zendesk", {})).toBeUndefined()
	expect(signInOption("zendesk", { subdomain: "acme" })).toMatchObject({ ready: true })
	expect(signInOption("no-such-service", {})).toBeUndefined()
})
