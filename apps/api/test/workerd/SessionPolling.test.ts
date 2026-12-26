import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import { expect, it } from "vitest"
import { piSessionHelpers } from "./PiSessionStack.ts"

it("recovers a reset during status polling without retrying a write or hiding repeated resets", async () => {
	const requests: Array<string> = []
	const server = createServer((request, response) => {
		requests.push(request.method + " " + request.url)
		if (requests.length === 1 || requests.length === 3) {
			response
				.writeHead(200)
				.end(JSON.stringify({ status: requests.length === 1 ? "running" : "idle" }))
		} else {
			request.socket.resetAndDestroy()
		}
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	try {
		const address = server.address()
		assert.ok(address && typeof address === "object")
		const api = piSessionHelpers({
			baseUrl: () => "http://127.0.0.1:" + address.port,
			agentId: () => "",
			environmentId: () => "",
		})
		const session = await api.waitForSession("one", (s) => s.status === "idle", 3000)
		expect(session.status).toBe("idle")
		await expect(api.createResource("/v1/agents", {})).rejects.toThrow("fetch failed")
		await expect(api.waitForSession("two", () => true, 3000)).rejects.toThrow("fetch failed")
		expect(requests).toEqual([
			"GET /v1/sessions/one",
			"GET /v1/sessions/one",
			"GET /v1/sessions/one",
			"POST /v1/agents",
			"GET /v1/sessions/two",
			"GET /v1/sessions/two",
		])
	} finally {
		server.closeAllConnections()
		server.close()
	}
})
