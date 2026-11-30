// @vitest-environment happy-dom
import { CopyButton } from "@checkfu/ui/copy-button"
import { cleanup, fireEvent, render } from "@testing-library/react"
import { act } from "react"
import { afterEach, expect, it, vi } from "vitest"

afterEach(() => {
	cleanup()
	vi.unstubAllGlobals()
})

it.each(["missing", "throws", "denied"] as const)(
	"gives manual copy feedback when the clipboard is %s",
	async (failure) => {
		const writeText = vi.fn(() => {
			if (failure === "throws") {
				throw new Error("Unavailable")
			}
			return Promise.reject(new Error("Denied"))
		})
		vi.stubGlobal("navigator", {
			userAgent: navigator.userAgent,
			clipboard: failure === "missing" ? undefined : { writeText },
		})
		const view = render(
			<CopyButton value="https://example.test/file?token=fixture" label="Copy link" />,
		)
		const button = view.getByRole("button", { name: "Copy link" })
		await act(async () => {
			fireEvent.click(button)
		})
		expect(view.getByRole("status").textContent).toBe(
			"Could not copy. Select and copy the text manually.",
		)
		expect(view.getByRole("button", { name: "Copy link" })).toBe(button)
		expect(view.container.textContent).not.toContain("token=fixture")
		if (failure !== "missing") {
			expect(writeText).toHaveBeenCalledExactlyOnceWith("https://example.test/file?token=fixture")
		}
	},
)

it("announces only the latest settled attempt for the displayed value", async () => {
	const stale = Promise.withResolvers<void>()
	const first = Promise.withResolvers<void>()
	const second = Promise.withResolvers<void>()
	const writeText = vi
		.fn<(text: string) => Promise<void>>()
		.mockReturnValueOnce(stale.promise)
		.mockReturnValueOnce(first.promise)
		.mockReturnValueOnce(second.promise)
	vi.stubGlobal("navigator", { userAgent: navigator.userAgent, clipboard: { writeText } })
	const view = render(<CopyButton value="First" />)
	const original = view.getByRole("button", { name: "Copy" })
	original.focus()
	const press = () => fireEvent.click(view.getByRole("button", { name: "Copy" }))
	press()
	view.rerender(<CopyButton value="Second" />)
	expect(view.getByRole("button", { name: "Copy" })).toBe(original)
	expect(document.activeElement).toBe(original)
	press()
	await act(async () => {
		stale.resolve()
	})
	expect(view.getByRole("status").textContent).toBe("")
	press()
	await act(async () => {
		first.reject(new Error("Denied"))
	})
	expect(view.getByRole("status").textContent).toBe("")
	await act(async () => {
		second.resolve()
	})
	expect(view.getByRole("button", { name: "Copied" })).toBeDefined()
	expect(view.getByRole("status").textContent).toBe("Copied")
	expect(writeText.mock.calls).toEqual([["First"], ["Second"], ["Second"]])
})

it("replaces the manual-copy error after a successful retry", async () => {
	const writeText = vi
		.fn<(text: string) => Promise<void>>()
		.mockRejectedValueOnce(new Error("Denied"))
		.mockResolvedValueOnce(undefined)
	vi.stubGlobal("navigator", { userAgent: navigator.userAgent, clipboard: { writeText } })
	const view = render(<CopyButton value="Report" />)
	const button = view.getByRole("button", { name: "Copy" })
	await act(async () => {
		fireEvent.click(button)
	})
	expect(view.getByRole("status").textContent).toContain("Could not copy.")
	await act(async () => {
		fireEvent.click(button)
	})
	expect(view.getByRole("status").textContent).toBe("Copied")
	expect(view.getByRole("button", { name: "Copied" })).toBe(button)
	expect(writeText.mock.calls).toEqual([["Report"], ["Report"]])
})

it("does not schedule a reset timer when copying finishes after unmount", async () => {
	const pending = Promise.withResolvers<void>()
	vi.stubGlobal("navigator", {
		userAgent: navigator.userAgent,
		clipboard: { writeText: () => pending.promise },
	})
	const view = render(<CopyButton value="Report" />)
	fireEvent.click(view.getByRole("button", { name: "Copy" }))
	view.unmount()
	const timer = vi.spyOn(globalThis, "setTimeout")
	try {
		await act(async () => {
			pending.resolve()
		})
		expect(timer.mock.calls.some((entry) => entry[1] === 1500)).toBe(false)
	} finally {
		timer.mockRestore()
	}
})
