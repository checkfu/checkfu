import { runInNewContext } from "node:vm"
import { describe, expect, it } from "vitest"
import { inviteScript } from "../src/Http/InvitePage.ts"

interface PageElement {
	disabled?: boolean
	hidden?: boolean
	textContent?: string
	value?: string
	select: () => void
	onclick?: () => Promise<void>
}

const open = (answer: () => Promise<Response>) => {
	const elements = new Map<string, PageElement>()
	const element = (id: string) => {
		const found = elements.get(id) ?? { select: () => undefined }
		elements.set(id, found)
		return found
	}
	element("joined").hidden = true
	runInNewContext(inviteScript, {
		location: { hash: "#invite_1", pathname: "/v1/invites/accept" },
		history: { replaceState: () => undefined },
		document: { getElementById: element },
		fetch: answer,
	})
	return element
}

describe("invitation page", () => {
	it("shows the key of an accepted invitation", async () => {
		const page = open(() =>
			Promise.resolve(
				Response.json({
					member: { role: "member" },
					api_key: { workspace_id: "ws_shop", secret: "sk-one" },
				}),
			),
		)
		await page("accept").onclick?.()
		expect(page("status").textContent).toContain("You joined ws_shop as member.")
		expect(page("joined").hidden).toBe(false)
		expect(page("key").value).toBe("sk-one")
	})

	it("asks for a new link only when the invitation cannot be used", async () => {
		const page = open(() => Promise.resolve(new Response(null, { status: 404 })))
		await page("accept").onclick?.()
		expect(page("status").textContent).toContain(
			"ask the person who invited you for another API key",
		)
		expect(page("accept").disabled).toBe(true)
		expect(page("joined").hidden).toBe(true)
	})

	it.each([
		["no answer", () => Promise.reject(new TypeError("Failed to fetch"))],
		["a server error", () => Promise.resolve(new Response(null, { status: 503 }))],
	])("lets the person try again after %s", async (_, answer) => {
		const page = open(answer)
		await page("accept").onclick?.()
		expect(page("status").textContent).toBe("Could not accept the invitation. Try again.")
		expect(page("accept").disabled).toBe(false)
	})
})
