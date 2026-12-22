import { expect, it } from "vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { requestSchemaMessage } from "../src/RequestFields.ts"

it("omits ambiguous corrections and quotes the field without exposing its value", () => {
	const decode = Schema.decodeUnknownEffect(
		Schema.Struct({
			start: Schema.optionalKey(Schema.String),
			state: Schema.optionalKey(Schema.String),
		}),
		{ onExcessProperty: "error" },
	)
	for (const key of ["stat", 'bad"key\n']) {
		const issue = Effect.runSync(Effect.flip(decode({ [key]: "secret" })))
		expect(requestSchemaMessage(issue)).toBe(`Unknown field ${JSON.stringify(key)}.`)
	}
})
