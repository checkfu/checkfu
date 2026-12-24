import { expect, it } from "vitest"
import worker from "../src/Worker.ts"

it("calls the API at its public address, on behalf of the address that called", async () => {
	const seen: Array<Request> = []
	const response = await worker.fetch(
		new Request("https://mcp.example.com/mcp", {
			method: "POST",
			headers: {
				authorization: "Bearer cfk_fixture",
				"cf-connecting-ip": "192.0.2.1",
				"content-type": "application/json",
			},
			body: "{}",
		}),
		{
			API: {
				fetch: async (input, init) => {
					seen.push(new Request(input, init))
					return Response.json({}, { status: 401 })
				},
			},
			CHECKFU_PUBLIC_API_URL: "https://checkfu-api.example.workers.dev",
		},
	)
	expect(response.status).toBe(401)
	expect(seen.map(({ url }) => url)).toEqual([
		"https://checkfu-api.example.workers.dev/v1/auth/verify",
	])
	expect(seen[0]?.headers.get("cf-connecting-ip")).toBe("192.0.2.1")
	expect(seen[0]?.headers.get("authorization")).toBe("Bearer cfk_fixture")
})
