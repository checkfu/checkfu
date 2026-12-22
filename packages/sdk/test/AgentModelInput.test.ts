import { expect, it } from "@effect/vitest"
import * as Schema from "effect/Schema"
import { CreateAgentBody, UpdateAgentBody } from "../src/Api.ts"

it("requires nonblank model IDs on agent creation and update", () => {
	for (const decode of [
		Schema.decodeUnknownSync(CreateAgentBody),
		Schema.decodeUnknownSync(UpdateAgentBody),
	]) {
		for (const id of ["", "   ", "\t"]) {
			for (const model of [id, { id }]) {
				expect(() => decode({ name: "Bob", model })).toThrow(/model/iu)
			}
		}
		for (const model of [
			"o3",
			{ id: "openai/o3", provider_credential_id: `pcrd_${"a".repeat(32)}` },
		]) {
			expect(decode({ name: "Bob", model }).model).toEqual(model)
		}
	}
})
