// @vitest-environment happy-dom

import { BrowserHost } from "effect/ui/html"
import { waitFor } from "@testing-library/dom"
import { Effect } from "effect"
import { afterEach, expect, it, vi } from "vitest"
import { ApiKeys } from "../src/pages/ApiKeys.ts"
import { click, mountView, stubApi, submit, type } from "./native-dom.ts"

afterEach(() => vi.unstubAllGlobals())

const date = "2026-12-01T00:00:00.000Z"
const key = (id: string, name: string, archived = false) => ({
	id,
	type: "api_key",
	name,
	hint: `cfu_${id.slice(-4)}`,
	status: archived ? "archived" : "active",
	created_at: date,
	archived_at: archived ? date : null,
})

it("creates a key, shows its secret once, and archives a key after confirmation", async () => {
	const keys = new Map([["key_0001", key("key_0001", "Deploy bot")]])
	const secret = "cfu_secret_shown_once"
	const sent = stubApi(({ method, path, body }) => {
		if (method === "GET" && path.startsWith("/v1/api_keys?")) {
			return { body: { data: [...keys.values()].toReversed(), next_page: null } }
		}
		if (method === "POST" && path === "/v1/api_keys") {
			const { name } = body as { name: string }
			const created = key("key_0002", name)
			keys.set(created.id, created)
			return { status: 201, body: { ...created, secret } }
		}
		if (method === "POST" && path === "/v1/api_keys/key_0001/archive") {
			const archived = key("key_0001", "Deploy bot", true)
			keys.delete(archived.id)
			return { body: archived }
		}
		throw new Error(`Unexpected request ${method} ${path}`)
	})
	const page = await mountView("/api-keys", (container) =>
		BrowserHost.mountEffect(ApiKeys, Effect.succeed({}), container),
	)
	await page.findByText("Deploy bot")
	expect(sent[0]?.path).toBe("/v1/api_keys?limit=100&order=desc")

	await click(page.getByRole("button", { name: "Create API key" }))
	const name = page.getByLabelText<HTMLInputElement>("Name")
	await type(name, "CI runner")
	await submit(name.closest("form"))
	await page.findByText(secret)
	expect(page.getByText(/Store this key now/u)).toBeTruthy()
	expect(page.getByRole("button", { name: "Copy API key" })).toBeTruthy()
	await page.findByText("CI runner")
	expect(sent.filter(({ method }) => method === "POST").map(({ body }) => body)).toEqual([
		{ name: "CI runner" },
	])

	await click(page.getByRole("button", { name: "Done" }))
	await waitFor(() => expect(page.queryByText(secret)).toBeNull())

	await click(page.getByRole("button", { name: "Archive Deploy bot" }))
	expect(page.getByText(/Archiving is permanent/u)).toBeTruthy()
	await click(page.getByRole("button", { name: "Archive key" }))
	await waitFor(() => expect(page.queryByText("Deploy bot")).toBeNull())
	expect(sent.some(({ path }) => path === "/v1/api_keys/key_0001/archive")).toBe(true)
	expect(page.getByRole("status").textContent).toBe("Archived “Deploy bot”.")
})

it("tells a named key that only the root key can manage API keys", async () => {
	stubApi(() => ({
		status: 403,
		body: { type: "error", error: { type: "permission_error", message: "Forbidden." } },
	}))
	const page = await mountView("/api-keys", (container) =>
		BrowserHost.mountEffect(ApiKeys, Effect.succeed({}), container),
	)
	await page.findByText(/Only this deployment's root key can manage API keys/u)
	expect(page.queryByRole("button", { name: "Create API key" })).toBeNull()
})

it("reads a key past its expiry as Expired, and shows each key's expiry and last use", async () => {
	stubApi(({ method, path }) => {
		if (method === "GET" && path.startsWith("/v1/api_keys?")) {
			return {
				body: {
					data: [
						{ ...key("key_0003", "Lapsed bot"), expires_at: "2026-01-01T00:00:00.000Z" },
						{
							...key("key_0004", "Fresh bot"),
							expires_at: "2999-01-01T00:00:00.000Z",
							last_used_at: date,
						},
					],
					next_page: null,
				},
			}
		}
		throw new Error(`Unexpected request ${method} ${path}`)
	})
	const page = await mountView("/api-keys", (container) =>
		BrowserHost.mountEffect(ApiKeys, Effect.succeed({}), container),
	)
	const lapsed = (await page.findByText("Lapsed bot")).closest("tr")
	const fresh = page.getByText("Fresh bot").closest("tr")
	expect(lapsed?.textContent).toContain("Expired")
	expect(lapsed?.textContent).toContain("Never")
	expect(lapsed?.querySelector('time[datetime="2026-01-01T00:00:00.000Z"]')).not.toBeNull()
	expect(fresh?.textContent).toContain("Active")
	expect(fresh?.querySelector('time[datetime="2999-01-01T00:00:00.000Z"]')).not.toBeNull()
	expect(page.getByRole("button", { name: "Archive Lapsed bot" })).toBeTruthy()
})

it("creates a key limited to the scopes typed, and shows each key's scopes (KIR-880)", async () => {
	const keys = [
		{ ...key("key_0005", "Reporter"), scopes: ["sessions:read"] },
		key("key_0006", "Ops"),
	]
	const sent = stubApi(({ method, path, body }) => {
		if (method === "GET" && path.startsWith("/v1/api_keys?")) {
			return { body: { data: keys, next_page: null } }
		}
		if (method === "POST" && path === "/v1/api_keys") {
			const { name, scopes } = body as { name: string; scopes: ReadonlyArray<string> }
			return { status: 201, body: { ...key("key_0007", name), scopes, secret: "cfu_scoped" } }
		}
		throw new Error(`Unexpected request ${method} ${path}`)
	})
	const page = await mountView("/api-keys", (container) =>
		BrowserHost.mountEffect(ApiKeys, Effect.succeed({}), container),
	)
	expect((await page.findByText("Reporter")).closest("tr")?.textContent).toContain("sessions:read")
	expect(page.getByText("Ops").closest("tr")?.textContent).toContain("All")

	await click(page.getByRole("button", { name: "Create API key" }))
	const name = page.getByLabelText<HTMLInputElement>("Name")
	await type(name, "Watcher")
	await type(page.getByLabelText<HTMLInputElement>("Scopes"), "sessions:read, agents:read")
	await submit(name.closest("form"))
	await page.findByText("cfu_scoped")
	expect(sent.filter(({ method }) => method === "POST").map(({ body }) => body)).toEqual([
		{ name: "Watcher", scopes: ["sessions:read", "agents:read"] },
	])
})

it("says that a key may exist when the answer to its creation was lost, but not when it was refused", async () => {
	let lost = true
	const keys = [key("key_0001", "Deploy bot")]
	stubApi(({ method }) => {
		if (method === "GET") {
			return { body: { data: keys.toReversed(), next_page: null } }
		}
		if (lost) {
			keys.push(key("key_0002", "CI runner"))
			throw new TypeError("Failed to fetch")
		}
		return {
			status: 400,
			body: { error: { type: "invalid_request_error", message: "Unknown scope." } },
		}
	})
	const page = await mountView("/api-keys", (container) =>
		BrowserHost.mountEffect(ApiKeys, Effect.succeed({}), container),
	)
	await page.findByText("Deploy bot")
	await click(page.getByRole("button", { name: "Create API key" }))
	const name = page.getByLabelText<HTMLInputElement>("Name")
	await type(name, "CI runner")
	await submit(name.closest("form"))
	await page.findByText(/The key may exist without having shown its secret/u)
	await page.findByRole("button", { name: "Archive CI runner" })
	expect(name.value).toBe("CI runner")

	lost = false
	await submit(name.closest("form"))
	await page.findByText("Unknown scope.")
	expect(page.queryByText(/The key may exist/u)).toBeNull()
})
