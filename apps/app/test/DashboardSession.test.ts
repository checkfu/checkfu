import assert from "node:assert/strict"
import { expect, it, vi } from "vitest"
import { fixtureApi } from "./helpers/DashboardSession.ts"

it("only resolves active tokens issued by this fixture before forwarding writes", async () => {
	const writes: Array<string> = []
	const api = fixtureApi("fixture-key", async (input, init) => {
		const request = new Request(input, init)
		expect(request.headers.get("authorization")).toBe("Bearer fixture-key")
		writes.push(await request.text())
		return new Response(null, { status: 201 })
	})
	const send = async (token: string) =>
		(
			await api.fetch("https://api.test/write", {
				method: "POST",
				headers: { authorization: "Bearer " + token },
				body: "payload",
			})
		).status
	const session = await api.dashboardSession({ type: "open", key: "fixture-key" })
	assert.ok(session?.type === "opened")
	expect(await send("fixture-key")).toBe(401)
	expect(await send("cfds_unknown")).toBe(401)
	expect(await send(session.token)).toBe(201)
	await api.dashboardSession({ type: "revoke", id: session.id, token: session.token })
	expect(await send(session.token)).toBe(401)
	const next = await api.dashboardSession({ type: "open", key: "fixture-key" })
	assert.ok(next?.type === "opened")
	const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_000)
	try {
		expect(await send(next.token)).toBe(401)
	} finally {
		clock.mockRestore()
	}
	expect(writes).toEqual(["payload"])
})

it("releases the RPC result even if reading its data fails", async () => {
	const { sessionCommand } = await import("../sessions.ts")
	const released = vi.fn()
	const owner = {
		dashboardSession: async () => ({
			type: "opened",
			id: "test",
			get token(): string {
				throw new Error("Unusable session data")
			},
			[Symbol.dispose]: released,
		}),
	}
	await expect(
		sessionCommand({ OWNER_API: owner }, { type: "open", key: "fixture-key" }),
	).rejects.toThrow("Unusable session data")
	expect(released).toHaveBeenCalledOnce()
})
