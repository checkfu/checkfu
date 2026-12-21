import type { JsonObject } from "effect/Schema"
import { expect } from "vitest"
import { TEST_API_KEY } from "../../../mcp/test/helpers/McpHarness.ts"
export const memberKey = async (apiFetch: typeof globalThis.fetch, api: string) => {
	const post = async (path: string, body: JsonObject) => {
		const data = JSON.stringify(body)
		const response = await apiFetch(api + path, {
			method: "POST",
			body: data,
			headers: {
				authorization: "Bearer " + TEST_API_KEY,
				"content-type": "application/json",
				"content-length": String(data.length),
			},
		})
		expect(response.status).toBe(201)
		return (await response.json()) as { id: string; secret: string }
	}
	const member = await post("/v1/workspaces/ws_default/members", {
		identifier: "reader",
		display_name: "Reader",
		role: "member",
	})
	const key = await post("/v1/api_keys", {
		name: "Reader",
		workspace_id: "ws_default",
		member_id: member.id,
	})
	return key.secret
}
