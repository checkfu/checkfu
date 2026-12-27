import { fireEvent, waitFor, within } from "@testing-library/dom"
import { expect, vi } from "vitest"
import { button, choose, click, flush, submit } from "./native-dom.ts"

export const pickWhileUploading = async (
	container: HTMLElement,
	action: string,
	failed: boolean,
	writes: () => ReadonlyArray<unknown>,
) => {
	const previous = globalThis.fetch
	const held = Promise.withResolvers<Response>()
	const saved = {
		type: "file",
		id: "file_saved",
		filename: "saved.csv",
		size: 11,
		origin: { type: "upload" },
	}
	const uploaded = { ...saved, id: "file_uploaded", filename: "new.csv" }
	let attempts = 0
	const success = () => Response.json(uploaded, { status: 201 })
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(
			typeof input === "object" && "url" in input ? input.url : input,
			"https://dashboard.test",
		)
		if (url.pathname === "/v1/files") {
			if (init?.method === "POST") {
				attempts++
				return attempts === 1 ? held.promise : success()
			}
			return Response.json({ data: [saved], next_page: null })
		}
		for (const file of [saved, uploaded]) {
			if (url.pathname === "/v1/files/" + file.id) {
				return Response.json(file)
			}
		}
		return previous(input, init)
	})
	const screen = within(container)
	const field = await waitFor(
		() => {
			const input = container.querySelector<HTMLInputElement>("input[type=file]")
			if (!input || input.disabled) {
				throw new Error("Waiting for file input")
			}
			return input
		},
		{ timeout: 8000 },
	)
	await flush(async () =>
		fireEvent.change(field, { target: { files: [new File(["new"], uploaded.filename)] } }),
	)
	await waitFor(() => expect(attempts).toBe(1))
	if (failed) {
		held.resolve(
			Response.json({ error: { type: "api_error", message: "Try again" } }, { status: 503 }),
		)
		await screen.findByRole("button", { name: "Retry attachment" })
	}
	await click(button(container, "Choose a saved File"))
	const picker = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Saved File" })
	await waitFor(() => expect(picker.options.length).toBe(2))
	await choose(picker, saved.id)
	await click(button(container, "Use file"))
	await screen.findByRole("textbox", { name: "File mount path" })
	expect(button(container, action).disabled).toBe(true)
	await submit(container.querySelector("form"))
	expect(writes()).toEqual([])
	if (failed) {
		await click(button(container, "Retry attachment"))
	} else {
		held.resolve(success())
	}
	await waitFor(() => expect(button(container, action).disabled).toBe(false), { timeout: 5000 })
	await submit(container.querySelector("form"))
	await waitFor(
		() =>
			expect(writes()).toMatchObject([
				{ resources: [{ file_id: saved.id }, { file_id: uploaded.id }] },
			]),
		{ timeout: 5000 },
	)
}
