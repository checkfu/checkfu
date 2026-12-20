// @vitest-environment happy-dom
import { BrowserHost } from "effect/ui/html"
import { waitFor } from "@testing-library/dom"
import { afterEach, describe, expect, it, vi } from "vitest"
import { FileLibrary } from "../src/pages/FileLibrary.ts"
import { mountView, stubApi } from "./native-dom.ts"

const AT = "2026-12-19T00:00:00.000Z"

const sessionFile = (id: string, filename: string, path: string) => ({
	id,
	type: "file",
	filename,
	mime_type: "text/plain",
	size: 41,
	downloadable: true,
	created_at: AT,
	expires_at: null,
	metadata: {},
	origin: { type: "session", session_id: "sess_1", turn: 1, path },
})

afterEach(() => {
	vi.unstubAllGlobals()
	document.body.innerHTML = ""
})

describe("file library", () => {
	it("shows the folder of session files that share a name, so each row says where it came from", async () => {
		stubApi(() => ({
			body: {
				data: [
					sessionFile("file_aaaaaaaaaaaaaaaaaaaaaaaa", "HEAD", ".git/HEAD"),
					sessionFile("file_bbbbbbbbbbbbbbbbbbbbbbbb", "HEAD", ".git/logs/HEAD"),
					sessionFile("file_cccccccccccccccccccccccc", "notes.md", "notes.md"),
				],
				next_page: null,
			},
		}))
		const page = await mountView("/files?session_id=sess_1", (container) =>
			BrowserHost.mountEffect(FileLibrary, { session_id: "sess_1" }, container),
		)
		const rowText = () =>
			[...page.container.querySelectorAll("tbody tr")].map(
				(row) => row.querySelector("td")?.textContent?.replaceAll(/\s+/gu, " ").trim() ?? "",
			)
		await waitFor(() => expect(rowText()).toHaveLength(3))
		expect(rowText()).toEqual(["HEAD.git/HEAD", "HEAD.git/logs/HEAD", "notes.md"])
		await page.unmount()
	})
})
