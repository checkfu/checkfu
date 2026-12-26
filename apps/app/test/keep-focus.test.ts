// @vitest-environment happy-dom
import { waitFor, within } from "@testing-library/dom"
import { PageHeader } from "@checkfu/ui/collection"
import { Effect, Schema } from "effect"
import { BrowserHost, Html } from "effect/ui/html"
import { afterEach, expect, it, vi } from "vitest"
import { FocusOnMount } from "../src/effect-ui/FocusOnMount.ts"
import { keepFocus } from "../src/effect-ui/KeepFocus.ts"
import { click, mountRoute, mountView, settle, stubApi } from "./native-dom.ts"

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

it.each([{ preserveFormFocus: true }, { onlyWhenUnfocused: true }])(
	"lets a form that loads later place the focus: %o",
	async (option) => {
		const Setup = Html.component({
			name: "Setup",
			model: Schema.Literals(["first", "loading", "second"]),
			message: Schema.Literals(["loading", "second"]),
			restore: false,
		}).make({
			init: () => "first",
			update: (_, step) => step,
			view: (h, step) =>
				h.main.children(
					h.button.on("click", "loading").children("Next"),
					h.button.on("click", "second").children("Loaded"),
					h.form.children(
						step === "first"
							? h.input.key("first").attr("aria-label", "First")
							: step === "loading"
								? "Loading"
								: h.input
										.key("second")
										.attr("aria-label", "Second")
										.onMount(FocusOnMount({ enabled: true, ...option })),
					),
				),
		})
		const page = await mountView("/", (container) =>
			BrowserHost.mountEffect(Setup, Effect.succeed({}), container),
		)
		const { stop } = keepFocus(page.getByRole("main"))
		try {
			page.getByRole("textbox", { name: "First" }).focus()
			await click(page.getByRole("button", { name: "Next" }))
			await waitFor(() => expect(document.activeElement?.tagName).toBe("FORM"))
			await click(page.getByRole("button", { name: "Loaded" }))
			await waitFor(() =>
				expect(document.activeElement).toBe(page.getByRole("textbox", { name: "Second" })),
			)
		} finally {
			stop()
		}
	},
)

it("leaves the focus on the page title when a control of the page asks for a free focus", async () => {
	const Page = Html.component({
		name: "Page",
		model: Schema.Null,
		message: Schema.Never,
		restore: false,
	}).make({
		init: () => null,
		update: {},
		view: (h) =>
			h.main.children(
				PageHeader(h, {
					title: "Webhooks",
					focus: true,
					actions: [
						h.button
							.onMount(FocusOnMount({ enabled: true, onlyWhenUnfocused: true }))
							.children("Add webhook"),
					],
				}),
			),
	})
	const page = await mountView("/", (container) =>
		BrowserHost.mountEffect(Page, Effect.succeed({}), container),
	)
	const title = page.getByRole("heading", { name: "Webhooks" })
	expect(document.activeElement).toBe(title)
	await afterFrames()
	expect(document.activeElement).toBe(title)
})

it("lets the answer to a request take the focus, however soon it comes after the button went off", async () => {
	const view = document.defaultView
	if (view === null) {
		throw new Error("No window.")
	}
	const queued: Array<FrameRequestCallback> = []
	const frames = vi
		.spyOn(view, "requestAnimationFrame")
		.mockImplementation((run) => queued.push(run))
	const frame = async () => {
		await settle()
		for (const run of queued.splice(0)) {
			run(0)
		}
	}
	const main = document.createElement("main")
	const button = document.createElement("button")
	main.append(button)
	document.body.append(main)
	const { stop } = keepFocus(main)
	try {
		button.focus()
		// A browser takes the focus from a button that goes off; this DOM leaves it there.
		button.blur()
		button.disabled = true
		await frame()
		expect(document.activeElement).toBe(document.body)
		button.disabled = false
		const answer = document.createElement("h2")
		answer.tabIndex = -1
		main.append(answer)
		view.requestAnimationFrame(() => {
			if (document.activeElement === document.body) {
				answer.focus()
			}
		})
		await frame()
		await frame()
		await frame()
		expect(document.activeElement).toBe(answer)
	} finally {
		frames.mockRestore()
		stop()
		main.remove()
	}
})

it("keeps a focus that was placed before the rule had loaded", async () => {
	let load = () => {}
	const asked = new Promise<void>((resolve) => {
		load = resolve
	})
	const rule = await import("../src/effect-ui/KeepFocus.ts")
	vi.doMock("../src/effect-ui/KeepFocus.ts", async () => {
		await asked
		return rule
	})
	try {
		const { rowOf } = await members()
		const ben = await rowOf("ben")
		const remove = within(ben).getByRole("button", { name: "Remove" })
		remove.focus()
		load()
		await vi.dynamicImportSettled()
		await afterFrames()
		await click(remove)
		await within(ben).findByRole("button", { name: "Cancel" })
		await waitFor(() => expect(document.activeElement).not.toBe(document.body))
		expect(ben.contains(document.activeElement)).toBe(true)
	} finally {
		vi.doUnmock("../src/effect-ui/KeepFocus.ts")
	}
})

it("goes to the last row when the button below a list goes away", async () => {
	const main = document.createElement("main")
	main.innerHTML = "<ul><li>First</li><li>Last</li></ul><button>Load more</button>"
	document.body.append(main)
	const { stop } = keepFocus(main)
	try {
		const more = main.querySelector("button")
		more?.focus()
		more?.remove()
		await waitFor(() => expect(document.activeElement?.textContent).toBe("Last"))
	} finally {
		stop()
		main.remove()
	}
})

it.each([
	{ late: "nothing", path: "/environments", link: "New environment" },
	{ late: "the focus rule", path: "/environments", link: "New environment" },
	{ late: "the page", path: "/vaults", link: "New vault" },
])(
	"moves the focus into a page that does not place it itself, when $late loads late",
	async ({ late, path, link: name }) => {
		stubApi(() => ({ body: { data: [], has_more: false } }))
		const held = Promise.withResolvers<void>()
		const file =
			late === "nothing"
				? null
				: late === "the page"
					? "../src/pages/CreateResource.ts"
					: "../src/effect-ui/KeepFocus.ts"
		if (file !== null) {
			const loaded = await vi.importActual<object>(file)
			vi.doMock(file, async () => {
				await held.promise
				return loaded
			})
		}
		try {
			const page = await mountRoute(path)
			const link = await page.findByRole("link", { name }, { timeout: 15_000 })
			if (late !== "the focus rule") {
				await vi.dynamicImportSettled()
			}
			link.focus()
			await click(link)
			await waitFor(() => expect(link.isConnected).toBe(false))
			await afterFrames()
			if (late === "the page") {
				expect(page.queryByRole("heading", { level: 1, name })).toBeNull()
				expect(document.activeElement).toBe(page.getByRole("main"))
			}
			held.resolve()
			await page.findByRole("heading", { level: 1, name }, { timeout: 15_000 })
			await waitFor(() => expect(document.activeElement).toBe(page.getByRole("main")))
		} finally {
			held.resolve()
			if (file !== null) {
				vi.doUnmock(file)
			}
		}
	},
)
