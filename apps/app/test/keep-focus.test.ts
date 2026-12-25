// @vitest-environment happy-dom
import { waitFor, within } from "@testing-library/dom"
import { Effect, Fiber, Stream } from "effect"
import { afterEach, expect, it, vi } from "vitest"
import { keepFocus, keepFocusWhileDrawn } from "../src/effect-ui/KeepFocus.ts"
import { click, mountRoute, stubApi } from "./native-dom.ts"

afterEach(() => {
	vi.unstubAllGlobals()
})

const afterFrames = () =>
	new Promise<void>((resolve) => {
		requestAnimationFrame(() => {
			requestAnimationFrame(() => {
				requestAnimationFrame(() => resolve())
			})
		})
	})

const members = async () => {
	let names = ["ana", "ben", "cleo"]
	stubApi(({ path, method }) => {
		const { pathname } = new URL(path, "https://dashboard.test")
		if (!pathname.includes("/members")) {
			return { body: {} }
		}
		if (method === "DELETE") {
			names = names.filter((name) => !pathname.endsWith(`/${name}`))
			return { body: {} }
		}
		return {
			body: {
				members: names.map((name) => ({
					id: name,
					display_name: name,
					identifier: `${name}@example.com`,
					role: "member",
				})),
			},
		}
	})
	const page = await mountRoute("/members")
	await page.findByRole("table", { name: "Members" }, { timeout: 15_000 })
	const rowOf = async (name: string) => {
		const row = (await page.findByText(`${name}@example.com`)).closest("tr")
		if (row === null) {
			throw new Error(`No row for ${name}`)
		}
		return row
	}
	const press = async (name: string, label: string) => {
		const control = within(await rowOf(name)).getByRole("button", { name: label })
		control.focus()
		await click(control)
	}
	return { page, rowOf, press }
}

it("keeps the focus in a member's row through a question and its cancel, and moves it to the next row after a removal", async () => {
	const { page, rowOf, press } = await members()
	await press("ben", "Remove")
	const ben = await rowOf("ben")
	await waitFor(() => expect(document.activeElement).not.toBe(document.body))
	expect(ben.contains(document.activeElement)).toBe(true)

	await press("ben", "Cancel")
	await within(ben).findByRole("button", { name: "Remove" })
	await waitFor(() => expect(document.activeElement).not.toBe(document.body))
	expect(ben.contains(document.activeElement)).toBe(true)

	await press("ben", "Remove")
	await press("ben", "Confirm removal")
	await waitFor(() => expect(page.queryByText("ben@example.com")).toBeNull())
	const cleo = await rowOf("cleo")
	await waitFor(() => expect(document.activeElement).toBe(cleo))
})

it("leaves the focus alone once the person has pressed somewhere else", async () => {
	const { page, rowOf, press } = await members()
	await press("ben", "Remove")
	const cancel = within(await rowOf("ben")).getByRole("button", { name: "Cancel" })
	cancel.focus()
	page
		.getByRole("heading", { name: "Members" })
		.dispatchEvent(new Event("pointerdown", { bubbles: true }))
	cancel.blur()
	await click(cancel)
	await within(await rowOf("ben")).findByRole("button", { name: "Remove" })
	await afterFrames()
	expect(document.activeElement).toBe(document.body)
})

it("gives the focus of a closed question back to the control that opened it, and never to another control", async () => {
	const main = document.createElement("main")
	main.innerHTML =
		"<ul><li><button>First</button></li><li><button>Second</button></li><li><button>Third</button></li></ul>"
	document.body.append(main)
	const { stop } = keepFocus(main)
	try {
		const [first, second, third] = main.querySelectorAll("li")
		const opener = second?.querySelector("button")
		opener?.focus()
		const question = document.createElement("p")
		question.tabIndex = -1
		main.append(question)
		question.focus()
		question.remove()
		await waitFor(() => expect(document.activeElement).toBe(opener))

		opener?.remove()
		await waitFor(() => expect(document.activeElement).toBe(second))
		second?.remove()
		await waitFor(() => expect(document.activeElement).toBe(third))
		expect(first?.isConnected).toBe(true)

		main.replaceChildren(document.createElement("button"))
		main.tabIndex = -1
		await waitFor(() => expect(document.activeElement).toBe(main))
	} finally {
		stop()
		main.remove()
	}
})

it("keeps the focus that was placed before the rule arrived", async () => {
	const main = document.createElement("main")
	main.innerHTML = "<ul><li><button>First</button></li><li>Second</li></ul>"
	document.body.append(main)
	const [first, second] = main.querySelectorAll("li")
	first?.querySelector("button")?.focus()
	const rule = Effect.runFork(
		keepFocusWhileDrawn(main, Stream.concat(Stream.make("/members"), Stream.never)),
	)
	try {
		await afterFrames()
		first?.remove()
		await waitFor(() => expect(document.activeElement).toBe(second))
	} finally {
		await Effect.runPromise(Fiber.interrupt(rule))
		main.remove()
	}
})
