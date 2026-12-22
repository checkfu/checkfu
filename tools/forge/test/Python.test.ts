import { readFileSync } from "node:fs"
import { expect, it } from "vitest"
import { pythonClient } from "../src/Python.ts"

it("derives Python idempotency support from operation headers independently of body style", () => {
	const operation = {
		"x-forge-group-name": "items",
		responses: {},
	}
	const body = { requestBody: { content: { "application/json": {} } } }
	const keyed = { parameters: [{ in: "header", name: "Idempotency-Key", required: false }] }
	const paths = {
		"/items": {
			post: { ...operation, ...body, ...keyed, "x-forge-method-name": "create" },
			get: { ...operation, "x-forge-method-name": "list" },
		},
		"/run": { post: { ...operation, ...keyed, "x-forge-method-name": "run" } },
		"/copy": { post: { ...operation, ...body, "x-forge-method-name": "copy" } },
	}
	expect(JSON.parse(pythonClient(JSON.stringify({ paths })).content)).toEqual({
		"items.create": ["POST", "/items", "body", true],
		"items.list": ["GET", "/items", "query", false],
		"items.run": ["POST", "/run", "query", true],
		"items.copy": ["POST", "/copy", "body", false],
	})
})

it("keeps installed route capabilities aligned with the published API", () => {
	const spec = readFileSync(new URL("../../../openapi.json", import.meta.url), "utf8")
	const file = pythonClient(spec)
	expect(
		JSON.parse(readFileSync(new URL("../../../" + file.relativePath, import.meta.url), "utf8")),
	).toEqual(JSON.parse(file.content))
})
