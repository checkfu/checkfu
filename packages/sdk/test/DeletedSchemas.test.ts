import { describe, expect, it } from "@effect/vitest"
import * as Schema from "effect/Schema"
import { CredentialDeleted, VaultDeleted } from "../src/Api.ts"

describe("Public delete result schemas", () => {
	it("are a plain id and type", () => {
		const vault: VaultDeleted = { id: "vlt_1", type: "vault_deleted" }
		const credential: CredentialDeleted = { id: "vcrd_1", type: "vault_credential_deleted" }
		expect(Schema.decodeSync(VaultDeleted)(vault)).toEqual(vault)
		expect(Schema.decodeSync(CredentialDeleted)(credential)).toEqual(credential)
	})
})
