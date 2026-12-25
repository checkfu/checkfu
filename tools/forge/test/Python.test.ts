import { readFileSync } from "node:fs"
import { expect, it } from "vitest"
import { pythonClient } from "../src/Python.ts"

it("derives Python idempotency support and retry safety from the operation", () => {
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
		"/pause": {
			post: { ...operation, "x-forge-method-name": "pause", "x-checkfu-idempotent": true },
		},
		"/state": {
			put: { ...operation, "x-forge-method-name": "replace" },
			delete: { ...operation, "x-forge-method-name": "reset", "x-checkfu-idempotent": false },
		},
	}
	expect(JSON.parse(pythonClient(JSON.stringify({ paths })).content)).toEqual({
		"items.create": ["POST", "/items", "body", true, false],
		"items.list": ["GET", "/items", "query", false, true],
		"items.run": ["POST", "/run", "query", true, false],
		"items.copy": ["POST", "/copy", "body", false, false],
		"items.pause": ["POST", "/pause", "query", false, true],
		"items.replace": ["PUT", "/state", "query", false, true],
		"items.reset": ["DELETE", "/state", "query", false, false],
	})
})

it("keeps installed route capabilities aligned with the published API", () => {
	const spec = readFileSync(new URL("../../../openapi.json", import.meta.url), "utf8")
	const file = pythonClient(spec)
	expect(
		JSON.parse(readFileSync(new URL("../../../" + file.relativePath, import.meta.url), "utf8")),
	).toEqual(JSON.parse(file.content))
})
