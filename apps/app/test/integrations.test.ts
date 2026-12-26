// @vitest-environment happy-dom
import { BrowserHost } from "effect/ui/html"
import { waitFor } from "@testing-library/dom"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Integrations } from "../src/pages/Integrations.ts"
import { mountRoute, mountView, stubApi } from "./native-dom.ts"

const AT = "2026-12-19T00:00:00.000Z"

const endpoint = (id: string, automation_id: string) => ({
	id,
	type: "webhook",
	path: `/v1/incoming/${id}`,
	automation_id,
	metadata: {},
	created_at: AT,
	updated_at: AT,
})

const automation = (id: string, name: string) => ({
	id,
	type: "automation",
	name,
	status: "active",
	archived_at: null,
})

afterEach(() => {
	vi.unstubAllGlobals()
	document.body.innerHTML = ""
})

describe("integrations page", () => {
	it("names the automation each incoming endpoint starts", async () => {
		stubApi(({ path }) => {
			if (path.startsWith("/v1/inbound_bindings")) {
				return {
					body: {
						data: [
							endpoint("inb_aaaaaaaaaaaaaaaaaaaaaaaa", "auto_a"),
							{
								...endpoint("inb_bbbbbbbbbbbbbbbbbbbbbbbb", "auto_b"),
								automation_status: "paused",
							},
							{
								...endpoint("inb_cccccccccccccccccccccccc", "auto_gone"),
								automation_status: "archived",
							},
						],
						next_page: null,
					},
				}
			}
			if (path.startsWith("/v1/automations")) {
				return {
					body: {
						data: [automation("auto_a", "Triage A"), automation("auto_b", "Digest B")],
						next_page: null,
					},
				}
			}
			return { body: { api_url: "https://api.example.test" } }
		})
		const page = await mountView("/integrations", (container) =>
			BrowserHost.mountEffect(Integrations, {}, container),
		)
		const cardText = (id: string) =>
			page.container.querySelector(`#${id}`)?.textContent?.replaceAll(/\s+/gu, " ") ?? ""
		await waitFor(() =>
			expect(cardText("inb_aaaaaaaaaaaaaaaaaaaaaaaa")).toContain("Signed webhook · Triage A"),
		)
		expect(cardText("inb_bbbbbbbbbbbbbbbbbbbbbbbb")).toContain("Signed webhook · Digest B")
		expect(cardText("inb_cccccccccccccccccccccccc")).toContain("Signed webhook · auto_gone")
		expect(cardText("inb_bbbbbbbbbbbbbbbbbbbbbbbb")).toContain("Automation paused")
		expect(cardText("inb_cccccccccccccccccccccccc")).toContain("Inactive")
		expect(cardText("inb_cccccccccccccccccccccccc")).toContain("Revoke")
		await page.unmount()
	})

	it("does not call the endpoints none when reading them again fails", async () => {
		let failing = false
		stubApi(({ path }) => {
			if (path.startsWith("/v1/inbound_bindings")) {
				return failing
					? { status: 500, body: { type: "error", error: { type: "api_error", message: "No." } } }
					: { body: { data: [], next_page: null } }
			}
			if (path.startsWith("/v1/automations")) {
				return { body: { data: [], next_page: null } }
			}
			return { body: { api_url: "https://api.example.test" } }
		})
		const page = await mountRoute("/integrations")
		await page.findByText("No incoming endpoints.")
		await page.navigate("/models")
		await waitFor(() => expect(page.queryByText("No incoming endpoints.")).toBeNull())
		failing = true
		await page.back()
		await page.findByText(/Could not load incoming endpoints/u)
		expect(page.queryByText("No incoming endpoints.")).toBeNull()
		await page.unmount()
	})
})
