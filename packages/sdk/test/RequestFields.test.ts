import { expect, it } from "vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { requestSchemaMessage } from "../src/RequestFields.ts"

it("lists the fields when no single correction fits, without exposing the value", () => {
	const decode = Schema.decodeUnknownEffect(
		Schema.Struct({
			start: Schema.optionalKey(Schema.String),
			state: Schema.optionalKey(Schema.String),
		}),
		{ onExcessProperty: "error" },
	)
	for (const key of ["stat", 'bad"key\n']) {
		const issue = Effect.runSync(Effect.flip(decode({ [key]: "secret" })))
		expect(requestSchemaMessage(issue)).toBe(
			`Unknown field ${JSON.stringify(key)}. Expected one of "start", "state".`,
		)
	}
})

it("names a missing field, with its path only when it is nested", () => {
	const decode = Schema.decodeUnknownEffect(
		Schema.Struct({ name: Schema.String, model: Schema.Struct({ id: Schema.String }) }),
	)
	const message = (input: unknown) =>
		requestSchemaMessage(Effect.runSync(Effect.flip(decode(input))))
	expect(message({ model: { id: "m" } })).toBe('Missing field "name".')
	expect(message({ name: "n", model: {} })).toBe('Missing field "id".\n  at ["model"]["id"]')
})
