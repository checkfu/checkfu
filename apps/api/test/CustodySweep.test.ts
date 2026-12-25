import { readdirSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { OAuthClientId, WorkspaceId } from "@checkfu/sdk/Schemas"
import { expect, it } from "vitest"
import {
	checkedSweep,
	holderSweep,
	makeAesGcmCustodyCipher,
} from "../src/Connection/CustodyCipher.ts"
import { makeConnectSignIns, makeOAuthClients } from "../src/Connection/OAuthClients.ts"
import { makeCustodyDatabase } from "./helpers/CustodyDatabase.ts"

// Each place that seals with a vault key, and the step of POST /v1/custody/rewrap that seals it again.
// A place without a step keeps the old key: its secrets are lost once that key is removed. Raise SWEEP_STEPS with a
// step added here.
const SWEPT = {
	"Connection/CallerSigning.ts 1": "signing_keys: the private keys",
	"Connection/OAuthAuthorizations.ts 1": "vault: sign-ins waiting for their callback",
	"Connection/OAuthClients.ts 2": "oauth_clients: the app secrets; vault: connect page sign-ins",
	"Connection/OAuthGrantStore.ts 1": "vault: the access and refresh tokens",
	"Connection/ProviderCredentials.ts 2": "start: the model provider keys, created and changed",
	"Connection/SecretCustody.ts 1": "vault: the credentials",
	"Webhooks/TraceCustody.ts 1": "vault: the trace exporters of each workspace",
	"Workspace/SessionWorkspace.do.ts 1": "session: the repository tokens",
}

it("seals nothing with a vault key that a sweep does not seal again", () => {
	const src = fileURLToPath(new URL("../src/", import.meta.url))
	const places = readdirSync(src, { recursive: true, encoding: "utf8" })
		.filter((file) => file.endsWith(".ts") && file !== "Connection/CustodyCipher.ts")
		.map((file) => [file, readFileSync(src + file, "utf8").split(/\bcipher\.seal\(/u).length - 1])
		.filter(([, seals]) => seals !== 0)
		.map((place) => place.join(" "))
	expect(places.toSorted()).toEqual(Object.keys(SWEPT))
})

it("counts what a holder on the previous deploy's code or key holds as locked", () => {
	const current = makeAesGcmCustodyCipher({ keys: ["new", "old"] })
	const previous = makeAesGcmCustodyCipher({ keys: ["old"] })
	const later = makeAesGcmCustodyCipher({ keys: ["new"] })
	const held = { updated: 1, skipped: 2, locked: 1 }
	const nothing = { updated: 0, skipped: 0, locked: 0 }
	expect(checkedSweep(current, holderSweep(current, held))).toEqual(held)
	expect(checkedSweep(later, holderSweep(current, nothing))).toEqual(nothing)
	expect(checkedSweep(current, holderSweep(previous, held))).toEqual({ ...nothing, locked: 4 })
	expect(checkedSweep(current, held)).toEqual({ ...nothing, locked: 4 })
	expect(checkedSweep(current, nothing)).toEqual({ ...nothing, locked: 1 })
})

it("seals the secret of every OAuth client again, and counts none for a removed client", () => {
	const db = makeCustodyDatabase()
	const workspace = WorkspaceId.make("ws_default")
	const clients = (...keys: ReadonlyArray<string>) =>
		makeOAuthClients(db.sql, () => 1000, {
			cipher: makeAesGcmCustodyCipher({ keys }),
			scope: "oauth-clients",
		})
	const create = (service: string, digit: string, client_secret: string | null) => {
		const id = OAuthClientId.make(`oac_${digit.repeat(32)}`)
		clients("old").create(
			workspace,
			id,
			{
				service,
				client_id: "client",
				client_secret,
				settings: {},
				scopes: null,
				display_name: null,
				metadata: {},
			},
			null,
		)
		return id
	}
	try {
		create("tracker", "1", "app-secret")
		create("mail", "2", null)
		clients("old").remove(workspace, create("chat", "3", "removed-secret"))
		expect(clients("new").rewrap("rotate")).toEqual({ updated: 0, skipped: 0, locked: 2 })
		expect(clients("new", "old").rewrap("rotate")).toEqual({ updated: 2, skipped: 0, locked: 0 })
		expect(clients("new", "old").rewrap("rotate")).toEqual({ updated: 0, skipped: 2, locked: 0 })
		expect(clients("new").forService(workspace, "tracker")?.client_secret).toBe("app-secret")
		expect(clients("new").forService(workspace, "mail")?.client_secret).toBeNull()
	} finally {
		db.close()
	}
})

it("seals an open connect page sign-in again, and drops an expired one", () => {
	const db = makeCustodyDatabase()
	let now = 1000
	const signIns = (...keys: ReadonlyArray<string>) =>
		makeConnectSignIns(db.sql, () => now, {
			cipher: makeAesGcmCustodyCipher({ keys }),
			scope: "vlt_1",
		})
	const attempt = (id: string, expires_at: number) => ({
		id,
		nonce: "nonce",
		verifier: "verifier",
		workspace_id: WorkspaceId.make("ws_default"),
		service: "tracker",
		oauth_client_id: OAuthClientId.make(`oac_${"0".repeat(32)}`),
		token_hash: "hash",
		return_url: null,
		redirect_uri: "https://app.example/callback",
		connect_expires_at: 9000,
		expires_at,
	})
	try {
		signIns("lost").begin(attempt("expired", 2000))
		signIns("old").begin(attempt("open", 9000))
		now = 3000
		expect(signIns("new", "old").rewrap("rotate")).toEqual({ updated: 1, skipped: 0, locked: 0 })
		expect(signIns("new").take("open", "nonce")).toEqual(attempt("open", 9000))
	} finally {
		db.close()
	}
})
