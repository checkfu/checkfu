import { readFileSync } from "node:fs"
import { expect, it } from "vitest"
import { pythonClient } from "../src/Python.ts"

it("derives Python idempotency support, retry safety and query names from the operation", () => {
	const operation = {
		"x-forge-group-name": "items",
		responses: {},
	}
	const body = { requestBody: { content: { "application/json": {} } } }
	const keyed = { parameters: [{ in: "header", name: "Idempotency-Key", required: false }] }
	const paths = {
		"/items": {
			post: { ...operation, ...body, ...keyed, "x-forge-method-name": "create" },
			get: {
				...operation,
				"x-forge-method-name": "list",
				parameters: [
					{ in: "query", name: "limit" },
					{ in: "query", name: "created_at[gt]" },
				],
			},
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
	const [table] = pythonClient(JSON.stringify({ paths }))
	expect(JSON.parse(table.content)).toEqual({
		"items.create": ["POST", "/items", "body", true, false, []],
		"items.list": ["GET", "/items", "query", false, true, ["limit", "created_at[gt]"]],
		"items.run": ["POST", "/run", "query", true, false, []],
		"items.copy": ["POST", "/copy", "body", false, false, []],
		"items.pause": ["POST", "/pause", "query", false, true, []],
		"items.replace": ["PUT", "/state", "query", false, true, []],
		"items.reset": ["DELETE", "/state", "query", false, false, []],
	})
})

it("types a Python method from its path, body, query and result", () => {
	const paths = {
		"/groups/{group_id}/items": {
			get: {
				summary: "List items",
				"x-forge-group-name": "groups.items",
				"x-forge-method-name": "list",
				parameters: [
					{ in: "path", name: "group_id" },
					{ in: "query", name: "limit" },
				],
				responses: {},
			},
		},
		"/v1/files/{file_id}/content": { get: { summary: "Download a file", responses: {} } },
	}
	const [table, types] = pythonClient(JSON.stringify({ paths }))
	expect(JSON.parse(table.content)).toMatchObject({
		"files.download": ["GET", "/v1/files/{file_id}/content", "bytes", false, true, []],
	})
	expect(types.content).toContain("    items: GroupsItems[Result, Stream, Content]\n")
	expect(types.content).toContain(
		"    def list(self, group_id: str | int, /, *, params: Mapping[str, Any] | None = ...) -> Result:\n",
	)
	expect(types.content).toContain("    def download(self, file_id: str | int, /) -> Content:\n")
})

it("keeps installed route capabilities aligned with the published API", () => {
	const spec = readFileSync(new URL("../../../openapi.json", import.meta.url), "utf8")
	const [table, types] = pythonClient(spec)
	const installed = (path: string) =>
		readFileSync(new URL("../../../" + path, import.meta.url), "utf8")
	expect(JSON.parse(installed(table.relativePath))).toEqual(JSON.parse(table.content))
	expect(installed(types.relativePath)).toBe(types.content)
})
