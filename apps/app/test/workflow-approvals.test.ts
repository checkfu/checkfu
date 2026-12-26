// @vitest-environment happy-dom
import { fireEvent, waitFor } from "@testing-library/dom"
import { BrowserHost } from "effect/ui/html"
import { afterEach, expect, it, vi } from "vitest"
import { WorkflowApprovals } from "../src/pages/WorkflowApprovals.ts"
import { mountView, settle } from "./native-dom.ts"

afterEach(() => vi.unstubAllGlobals())

const inbox = (visit = 1) =>
	Response.json({
		data: [
			{
				id: "run1",
				automation_name: "Orders",
				automation_id: "automation1",
				run: 1,
				created_at: "2026-11-24T00:00:00.000Z",
				branch_waits: ["Inventory", "Shipping"].map((message) => ({
					branch_id: message,
					message,
					node: "review",
					kind: "approval",
					visit,
				})),
			},
		],
		next_page: null,
	})

it("keeps both decided visits disabled through a slow reload, a failed reload and a stale result", async () => {
	const held = Promise.withResolvers<Response>()
	const posts: Array<unknown> = []
	let reads = 0
	vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
		if (init.method === "POST") {
			posts.push(JSON.parse(String(init.body)))
			return Promise.resolve(Response.json({}))
		}
		reads++
		if (reads === 2) {
			return held.promise
		}
		if (reads === 3) {
			return Promise.resolve(
				Response.json(
					{ message: "Unavailable" },
					{ status: 503, headers: { "x-should-retry": "false" } },
				),
			)
		}
		return Promise.resolve(inbox(reads >= 5 ? 2 : 1))
	})
	const page = await mountView("/automations/approvals", (container) =>
		BrowserHost.mountEffect(WorkflowApprovals, {}, container),
	)
	try {
		const choices = () => [
			...page.container.querySelectorAll<HTMLButtonElement>("button[data-approval-run]"),
		]
		const disabled = () => choices().map((button) => button.disabled)
		await waitFor(() => expect(choices()).toHaveLength(4))
		choices()[0]!.click()
		await waitFor(() => expect(reads).toBe(2))
		await settle()
		expect(disabled()).toEqual([true, true, true, true])
		await waitFor(() => expect(disabled()).toEqual([true, true, false, false]), { timeout: 10_000 })
		expect(page.getByLabelText("Approval recorded").textContent).toContain("Approved.")
		held.resolve(inbox())
		await settle()
		for (const button of choices().slice(0, 2)) {
			fireEvent.click(button)
		}
		choices()[3]!.click()
		await waitFor(() => expect(reads).toBe(3))
		await waitFor(() =>
			expect(page.getByLabelText("Approval recorded").textContent).toContain("Declined."),
		)
		expect(disabled()).toEqual([true, true, true, true])
		page.getByText("Refresh").click()
		await waitFor(() => expect(reads).toBe(4))
		await settle()
		for (const button of choices()) {
			fireEvent.click(button)
		}
		await settle()
		expect(posts).toEqual([
			{ node: "review", visit: 1, branch_id: "Inventory", resolution: "approved" },
			{ node: "review", visit: 1, branch_id: "Shipping", resolution: "declined" },
		])
		page.getByText("Refresh").click()
		await waitFor(() => expect(disabled()).toEqual([false, false, false, false]))
		choices()[1]!.click()
		await waitFor(() =>
			expect(posts[2]).toEqual({
				node: "review",
				visit: 2,
				branch_id: "Inventory",
				resolution: "declined",
			}),
		)
	} finally {
		await page.unmount()
	}
}, 15_000)

it("names the values an approval message is missing", async () => {
	vi.stubGlobal("fetch", () =>
		Promise.resolve(
			Response.json({
				data: [
					{
						id: "run1",
						automation_name: "Refunds",
						automation_id: "automation1",
						run: 1,
						created_at: "2026-11-24T00:00:00.000Z",
						wait: {
							node: "ask",
							kind: "approval",
							message: "Pay  EUR to ?",
							absent_references: ["trigger.body.amount", "trigger.body.name"],
						},
						branch_waits: [
							{ branch_id: "b1", node: "ship", kind: "approval", message: "Ship order 7?" },
						],
					},
				],
				next_page: null,
			}),
		),
	)
	const page = await mountView("/automations/approvals", (container) =>
		BrowserHost.mountEffect(WorkflowApprovals, {}, container),
	)
	try {
		await page.findByText("Pay  EUR to ?", { normalizer: (text) => text })
		expect(page.getAllByText(/^No value for/u).map(({ textContent }) => textContent)).toEqual([
			"No value for trigger.body.amount, trigger.body.name",
		])
	} finally {
		await page.unmount()
	}
})

it("allows a refused visit to be retried while the list reloads", async () => {
	const held = Promise.withResolvers<Response>()
	let submits = 0
	vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
		if (init.method === "POST") {
			submits++
			return Promise.resolve(
				submits === 1
					? Response.json({ error: { message: "Refused" } }, { status: 409 })
					: Response.json({}),
			)
		}
		return submits === 0 ? Promise.resolve(inbox()) : held.promise
	})
	const page = await mountView("/automations/approvals", (container) =>
		BrowserHost.mountEffect(WorkflowApprovals, {}, container),
	)
	try {
		const approve = await page.findByRole("button", { name: /Approve .*Inventory/u })
		fireEvent.click(approve)
		await page.findByText("Refused")
		expect(
			page
				.getByRole("link", { name: /^View .*Orders · Run #1 · Inventory$/u })
				.getAttribute("href"),
		).toBe("/automations/automation1/runs/1")
		page.getByText("Refresh").click()
		await waitFor(() => expect(page.queryByText("Refused")).toBeNull())
		fireEvent.click(page.getByRole("button", { name: /Approve .*Inventory/u }))
		await waitFor(() => expect(submits).toBe(2))
		held.resolve(inbox())
		await waitFor(() =>
			expect(page.getByLabelText("Approval recorded").textContent).toContain("Approved."),
		)
	} finally {
		await page.unmount()
	}
})

it("says where an Agent's tool requests wait, which this page does not list", async () => {
	vi.stubGlobal("fetch", () => Promise.resolve(Response.json({ data: [], next_page: null })))
	const page = await mountView("/automations/approvals", (container) =>
		BrowserHost.mountEffect(WorkflowApprovals, {}, container),
	)
	await page.findByText("No pending approvals.")
	const link = page.getByRole("link", { name: "Sessions waiting on you" })
	expect(link.getAttribute("href")).toBe("/sessions?status=waiting")
	await page.unmount()
})
