import { describe, expect, it } from "@effect/vitest"
import * as AST from "effect/SchemaAST"
import { SessionEvent } from "../src/Api.ts"
import { SESSION_EVENT_REQUIRED_FIELDS } from "../src/SseStream.ts"

const COMMON_FIELDS = new Set(["id", "seq", "type", "created_at", "processed_at"])

describe("Promise session event checks", () => {
	it("require the same fields as the API's event schemas", () => {
		const fromSchema = Object.fromEntries(
			SessionEvent.members.map((member) => {
				const fields = Object.entries(member.fields)
				const type = member.fields.type.literal
				const required = fields
					.filter(([name, field]) => !COMMON_FIELDS.has(name) && !AST.isOptional(field.ast))
					.map(([name]) => name)
				return [type, required]
			}),
		)
		expect(SESSION_EVENT_REQUIRED_FIELDS).toEqual(fromSchema)
	})
})
